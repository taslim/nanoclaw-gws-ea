import type { AnswerEntry, DiagnosticsWriter, OutcomeEntry } from './writer.js';

let installed: DiagnosticsWriter | undefined;

export function setDiagnostics(writer: DiagnosticsWriter | undefined): void {
  installed = writer;
}

export function diagnosticsInstalled(): boolean {
  return installed !== undefined;
}

export function recordAnswer(entry: AnswerEntry): void {
  installed?.answer(entry);
}

export function recordOutcome(entry: OutcomeEntry): void {
  installed?.outcome(entry);
}
