/**
 * Public entrypoint for psql tab completion.
 *
 * The `LineEditor` (WP-24) accepts a `Completer` of shape
 * `(input, cursor) => Promise<CompletionResult>`. We return a CURRIED
 * factory `psqlCompleter(ctx)` that captures the settings reference so the
 * completer can read `ctx.settings.db` lazily on every call — important
 * because `\c` swaps out the live connection.
 *
 * `CompletionResult` (defined in lineEditor/complete.ts):
 *
 *   - candidates:    string[]   the list shown / inserted
 *   - commonPrefix:  string     longest prefix the editor can insert without
 *                               making a choice (`apply` walks this)
 *   - replaceLength: number     code-points to chop off the buffer before
 *                               inserting `candidates[i]` / commonPrefix
 *
 * The rule engine retains catalog origin metadata until this boundary, where
 * candidates are validated and converted to strings before common-prefix
 * calculation. `replaceLength` is the code-point length of the partial word
 * under the cursor (`currentWord`).
 */

import type { Completer, CompletionResult } from '../io/lineEditor/complete.js';
import type { ScanState } from '../types/scanner.js';
import type { PsqlSettings } from '../types/settings.js';
import { scanSql, type SlashCmdModeLookup } from '../scanner/sql.js';

import { splitForCompletion } from './matcher.js';
import {
  completionCandidateText,
  findCompletionCandidates,
  type CompleteContext,
} from './rules.js';

export type PsqlCompleterContext = {
  settings: PsqlSettings;
  /**
   * Accessor for the in-flight multi-line query buffer. Called on every
   * completion to fetch the raw, pre-scan text of the lines already submitted
   * for the current statement. Lets rules that need cross-line context (e.g.
   * `ANALYZE (` opened on the previous line) see beyond what the line editor
   * currently has in its single-line buffer.
   *
   * Optional: omitted (or returning `''`) puts the completer in the
   * single-line-only mode that existed before WP-25's multi-line plumbing,
   * matching what unit tests typically want.
   */
  getQueryBuf?: () => string;
  /** Live scanner state for lines already accepted into the query buffer. */
  getScanState?: () => ScanState;
  /** Argument-mode lookup used by the main scanner for backslash commands. */
  slashCmdMode?: SlashCmdModeLookup;
};

/**
 * Build a completer bound to the given settings. The settings reference is
 * captured by closure; we never snapshot, so changes to `settings.db` (via
 * `\c`) take effect immediately.
 */
export const psqlCompleter = (ctx: PsqlCompleterContext): Completer => {
  const completer: Completer = async (
    input: string,
    cursor: number,
  ): Promise<CompletionResult> => {
    // LineBuffer exposes a code-point cursor; string slicing uses UTF-16 code
    // units. Convert once so tokenization and contextual validation inspect
    // the same insertion point that the editor will mutate.
    const cursorOffset = Array.from(input).slice(0, cursor).join('').length;
    const { prevWords, currentWord, replaceLength } = splitForCompletion(
      input,
      cursorOffset,
    );
    const ruleCtx: CompleteContext = {
      settings: ctx.settings,
      queryBuf: ctx.getQueryBuf?.() ?? '',
    };
    const { candidates } = await findCompletionCandidates(
      prevWords,
      currentWord,
      ruleCtx,
    );

    // De-duplicate while preserving order.
    const seen = new Set<string>();
    const deduped: string[] = [];
    let hasCatalogCandidate = false;
    for (const candidate of candidates) {
      const c = completionCandidateText(candidate);
      if (
        typeof candidate !== 'string' &&
        introducesCommandBoundary(
          input,
          cursorOffset,
          currentWord,
          candidate.text,
          ctx.getScanState?.(),
          ctx.slashCmdMode,
        )
      ) {
        continue;
      }
      if (typeof candidate !== 'string') hasCatalogCandidate = true;
      if (!seen.has(c)) {
        seen.add(c);
        deduped.push(c);
      }
    }
    // Stable sort so the listing is predictable. The first-character sort
    // key uses lowercase so case-mixed candidate lists don't look chaotic.
    deduped.sort((a, b) => {
      const la = a.toLowerCase();
      const lb = b.toLowerCase();
      if (la < lb) return -1;
      if (la > lb) return 1;
      return 0;
    });

    let commonPrefix = longestCommonPrefix(deduped, currentWord);
    if (
      hasCatalogCandidate &&
      commonPrefix !== currentWord &&
      introducesCommandBoundary(
        input,
        cursorOffset,
        currentWord,
        commonPrefix,
        ctx.getScanState?.(),
        ctx.slashCmdMode,
      )
    ) {
      commonPrefix = currentWord;
    }

    return {
      candidates: deduped,
      commonPrefix,
      replaceLength,
    };
  };
  return completer;
};

/**
 * Check a remote candidate in the exact scanner context where the editor
 * would insert it. This catches quote-state changes across submitted lines,
 * while retaining backslashes that remain inside SQL quotes or identifiers.
 */
const introducesCommandBoundary = (
  input: string,
  cursor: number,
  currentWord: string,
  candidateText: string,
  initialState: ScanState | undefined,
  slashCmdMode: SlashCmdModeLookup | undefined,
): boolean => {
  const head = input.slice(0, cursor);
  const replacementStart = head.length - currentWord.length;
  const completed =
    head.slice(0, replacementStart) + candidateText + input.slice(cursor);
  const candidateEnd = replacementStart + candidateText.length;
  const lengthDelta = candidateText.length - currentWord.length;

  const originalBoundaries = commandBoundaryOffsets(
    input,
    initialState,
    slashCmdMode,
  );
  const completedBoundaries = commandBoundaryOffsets(
    completed,
    initialState,
    slashCmdMode,
  );
  if (originalBoundaries === null || completedBoundaries === null) return true;

  for (const boundary of completedBoundaries) {
    if (boundary < replacementStart) continue;
    if (boundary < candidateEnd) return true;

    const originalBoundary = boundary - lengthDelta;
    if (!originalBoundaries.has(originalBoundary)) return true;
  }

  return false;
};

/** Collect every psql command boundary while preserving scanner state. */
const commandBoundaryOffsets = (
  input: string,
  initialState: ScanState | undefined,
  slashCmdMode: SlashCmdModeLookup | undefined,
): Set<number> | null => {
  const boundaries = new Set<number>();

  let remaining = input;
  let consumedTotal = 0;
  let state = initialState;

  while (remaining.length > 0) {
    const result = scanSql(remaining, state, undefined, slashCmdMode);

    if (result.kind === 'backslash') {
      boundaries.add(consumedTotal + result.boundaryStart);
    }

    if (result.kind !== 'semicolon' && result.kind !== 'backslash') {
      return boundaries;
    }
    if (result.consumed <= 0) return null;

    consumedTotal += result.consumed;
    remaining = remaining.slice(result.consumed);
    state = result.nextState;
  }

  return boundaries;
};

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

/**
 * Return the longest common prefix of all candidates, but never shorter
 * than the user's partial input (so we don't backtrack the buffer when the
 * completion is a no-op).
 *
 * If there's a single candidate, returns it whole.
 */
const longestCommonPrefix = (
  candidates: readonly string[],
  fallback: string,
): string => {
  if (candidates.length === 0) return fallback;
  if (candidates.length === 1) return candidates[0];
  // Use code-point iteration so multi-byte characters don't get cut.
  const arrs = candidates.map((c) => Array.from(c));
  const minLen = arrs.reduce((m, a) => Math.min(m, a.length), Infinity);
  const out: string[] = [];
  for (let i = 0; i < minLen; i++) {
    const first = arrs[0][i];
    let ok = true;
    for (let j = 1; j < arrs.length; j++) {
      if (arrs[j][i] !== first) {
        ok = false;
        break;
      }
    }
    if (!ok) break;
    out.push(first);
  }
  // Common prefix should not be shorter than what's already typed.
  const candidatePrefix = out.join('');
  if (candidatePrefix.length >= fallback.length) return candidatePrefix;
  return fallback;
};
