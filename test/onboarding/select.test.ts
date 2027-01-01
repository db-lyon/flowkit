import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { multiSelect, singleSelect, NoTerminalError, PromptCancelled } from '../../src/onboarding/index.js';

function terminal() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(value: boolean) { this.isRaw = value; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  let transcript = '';
  output.on('data', chunk => { transcript += String(chunk); });
  return { input, output, read: () => transcript };
}

const choices = [
  { label: 'Fast', value: 'fast', hint: 'Use defaults' },
  { label: 'Custom', value: 'custom', checked: true },
];

describe('interactive choices', () => {
  it('shows context and accepts the checked choice', async () => {
    const tty = terminal();
    const result = singleSelect('Mode', choices, tty);
    expect(tty.input.isRaw).toBe(true);
    expect(tty.read()).toContain('2 of 2');
    expect(tty.read()).toContain('Use defaults');
    tty.input.write('\r');
    expect(await result).toBe('custom');
    expect(tty.input.isRaw).toBe(false);
    expect(tty.input.listenerCount('data')).toBe(0);
  });

  it('honors an explicit default and wraps with arrow keys', async () => {
    const tty = terminal();
    const result = singleSelect('Mode', choices, { ...tty, defaultValue: 'fast' });
    expect(tty.read()).toContain('1 of 2');
    tty.input.write('\x1b[A\r');
    expect(await result).toBe('custom');
  });

  it('toggles multiple choices without mutating defaults and supports none', async () => {
    const tty = terminal();
    const both = multiSelect('Tools', choices, tty);
    tty.input.write(' \r');
    expect(await both).toEqual(['fast', 'custom']);
    expect(tty.read()).toContain('2 selected');
    const none = multiSelect('Tools', choices, tty);
    tty.input.write('j \r');
    expect(await none).toEqual([]);
    expect(tty.read()).toContain('None');
    expect(choices[1].checked).toBe(true);
  });

  it.each(['interrupt', 'abort', 'end'])('restores raw state on %s', async method => {
    const tty = terminal();
    tty.input.isRaw = true;
    const controller = new AbortController();
    const result = multiSelect('Tools', choices, { ...tty, signal: controller.signal });
    if (method === 'interrupt') tty.input.write('\x03');
    if (method === 'abort') controller.abort();
    if (method === 'end') tty.input.end();
    await expect(result).rejects.toBeInstanceOf(PromptCancelled);
    expect(tty.input.isRaw).toBe(true);
    expect(tty.read()).toContain('Cancelled');
  });

  it('rejects ambiguous values and explains how to run unattended', async () => {
    const tty = terminal();
    await expect(singleSelect('Mode', [...choices, ...choices], tty)).rejects.toThrow('distinct');
    tty.output.isTTY = false;
    const result = singleSelect('Mode', choices, { ...tty, answeredBy: 'Pass --mode.' });
    await expect(result).rejects.toBeInstanceOf(NoTerminalError);
    await expect(result).rejects.toThrow('Pass --mode.');
    expect(tty.read()).toBe('');
  });

  it('removes terminal control sequences from labels and prompts', async () => {
    const tty = terminal();
    const result = singleSelect('Mode\r?', [{ label: 'Label\x1b[2J', value: 'x' }], tty);
    tty.input.write('\r');
    await result;
    expect(tty.read()).not.toContain('\x1b[2J');
    expect(tty.read()).toContain('Mode ?');
  });
});
