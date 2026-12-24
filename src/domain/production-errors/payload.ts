/** How the error reached its reporter. */
export const ERROR_ORIGINS = ["uncaught", "rejection", "handled"] as const;

export type ErrorOrigin = (typeof ERROR_ORIGINS)[number];

/** One stack frame: application code with its repository-relative position, or any other frame with its name only. */
export type ErrorFrame =
  | {
      readonly inApp: true;
      readonly path: string;
      readonly line: number;
      readonly column: number;
      readonly function?: string;
      /** No source map covered the frame: its position is that of the built file. */
      readonly unmapped?: true;
    }
  | { readonly inApp: false; readonly function?: string };

/** The errors of one interval that share a signature, an origin, a code and a commit. Times are epoch milliseconds. */
export interface ErrorGroup {
  readonly signature: string;
  readonly class: string;
  readonly code?: string;
  readonly origin: ErrorOrigin;
  /** Innermost first. */
  readonly frames: readonly ErrorFrame[];
  readonly commit?: string;
  readonly count: number;
  readonly firstSeen: number;
  readonly lastSeen: number;
}

/** The body of `POST /api/v1/errors`, as production-errors.v1.json describes it. */
export interface ErrorsPayload {
  readonly schemaVersion: 1;
  readonly runtime: { readonly name: "node"; readonly version: string };
  readonly groups: readonly ErrorGroup[];
  /** Requests for each commit, counts only. Checked, but not stored. */
  readonly traffic?: readonly {
    readonly commit?: string;
    readonly requests: number;
    readonly dropped: number;
    readonly lowerBound?: true;
  }[];
}
