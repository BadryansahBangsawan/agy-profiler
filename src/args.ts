import { ALL_COMMAND_NAMES, COMMAND_ALIASES } from './suggest.js';

/** Argument parsing. Small enough that a dependency would cost more than it saves. */

/**
 * Exit codes (documented in `agyp help` and the README):
 *   0 ok · 1 other error · 2 bad command, option or account name · 3 no account above the reserve
 *   4 agy is running · 5 credential problem · 6 another agyp command is busy
 * `agyp run` exits with agy's own exit code once agy has started.
 */
export const EXIT = { error: 1, usage: 2, noUsableAccount: 3, agyRunning: 4, credential: 5, busy: 6 } as const;

/** An expected failure: printed without a stack trace, exit code by subclass. */
export class UserError extends Error {
  readonly exitCode: number = EXIT.error;
}

/** Unknown command or option, missing argument, or an account name that matches nothing (or too much). */
export class UsageError extends UserError {
  override readonly exitCode: number = EXIT.usage;
}

/** agy is running, so the credential cannot be swapped safely. */
export class AgyRunningError extends UserError {
  override readonly exitCode: number = EXIT.agyRunning;
}

/** The live credential or a saved one is missing, unknown, unreadable or changed underneath us. */
export class CredentialError extends UserError {
  override readonly exitCode: number = EXIT.credential;
}

/** Another agyp command holds the vault lock. */
export class BusyError extends UserError {
  override readonly exitCode: number = EXIT.busy;
}

export interface Parsed {
  command: string;
  /** Positional arguments after the command. */
  positional: string[];
  /** `--foo` boolean flags, without the dashes. */
  flags: Set<string>;
  /** `--label x` style options. */
  options: Map<string, string>;
  /** Everything after a bare `--`, forwarded to agy untouched. */
  passthrough: string[];
}

const VALUE_OPTIONS = new Set(['label', 'email']);
const KNOWN_COMMANDS = new Set(ALL_COMMAND_NAMES);

function isLabelCommand(cmd: string): boolean {
  const primary = COMMAND_ALIASES[cmd] ?? cmd;
  return primary === 'login' || primary === 'adopt';
}


export function parseArgs(argv: string[]): Parsed {
  const separator = argv.indexOf('--');
  const own = separator === -1 ? argv : argv.slice(0, separator);
  const passthrough = separator === -1 ? [] : argv.slice(separator + 1);

  const flags = new Set<string>();
  const options = new Map<string, string>();
  const positional: string[] = [];

  for (let i = 0; i < own.length; i++) {
    const arg = own[i]!;
    if (arg === '-h') {
      flags.add('help');
    } else if (arg === '-d') {
      flags.add('default-browser');
    } else if (arg.startsWith('--')) {
      const name = arg.slice(2);
      let optName = name;
      let optVal: string | undefined;
      const eqIdx = name.indexOf('=');
      if (eqIdx !== -1) {
        optName = name.slice(0, eqIdx);
        optVal = name.slice(eqIdx + 1);
      }

      if (VALUE_OPTIONS.has(optName)) {
        const value = optVal !== undefined ? optVal : own[++i];
        if (!value) throw new UsageError(`--${optName} needs a value, e.g.: --${optName} ${optName === 'email' ? 'you@example.com' : 'PRO-4'}`);
        options.set(optName, value);
      } else if (optName === 'browser' || optName === 'system-browser' || optName === 'no-guest') {
        flags.add('default-browser');
      } else {
        flags.add(optName);
      }
    } else {
      positional.push(arg);
    }
  }

  // No command at all is the overview (`agyp`); `agyp help` and -h print the help.
  let command = (positional[0] ?? '').toLowerCase();
  let remainingPositional = positional.slice(1);

  // If the invocation is `<label> login` (e.g. `agyp pa login` or `agyp work add`),
  // normalize so command is `login` and label is `pa`.
  if (positional.length >= 2 && !KNOWN_COMMANDS.has(positional[0]!.toLowerCase())) {
    const candidate = positional[1]!.toLowerCase();
    if (isLabelCommand(candidate)) {
      command = candidate;
      if (!options.has('label')) {
        options.set('label', positional[0]!);
      }
      remainingPositional = positional.slice(2);
    }
  }

  // `agyp login PRO-4 you@example.com`: a label never contains "@", so this is the address.
  if (isLabelCommand(command) && !options.has('email')) {
    const at = remainingPositional.findIndex((arg) => arg.includes('@'));
    if (at !== -1) options.set('email', remainingPositional.splice(at, 1)[0]!);
  }

  // If the invocation is `login <label>` (e.g. `agyp login pa` or `agyp adopt work`),
  // extract the positional label if --label was not explicitly given.
  if (isLabelCommand(command) && !options.has('label') && remainingPositional.length > 0) {
    options.set('label', remainingPositional[0]!);
    remainingPositional = remainingPositional.slice(1);
  }

  return { command, positional: remainingPositional, flags, options, passthrough };
}

