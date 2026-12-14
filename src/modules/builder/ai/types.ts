/** What the builder asks the AI for, and what comes back. Providers: anthropic.ts (Claude), mock.ts. */

export interface AiFile {
  path: string;
  content: string;
}

export interface AiRequest {
  mode: "plan" | "build";
  text: string;
  projectName: string;
  files: AiFile[];
  /** The project's own instructions, written by its owner. */
  instructions?: string;
  currency: "INR" | "USD";
  /** Files the owner uploaded into public/, by the address they are served at. */
  assets?: { sitePath: string; contentType: string; width?: number; height?: number }[];
  signal: AbortSignal;
}

export interface AiResult {
  /** The full explanation shown in the chat (already streamed as text events). */
  text: string;
  /** path -> complete new content. A new path creates the file. */
  edits: Record<string, string>;
  /** One line for the version history. */
  summary: string;
  suggestions: string[];
  /** A complete self-contained HTML page for the live preview, when the visible app changed. */
  previewHtml?: string;
  model: string;
  usage?: { inputTokens: number; outputTokens: number };
}

export type AiEvent = { type: "text"; chunk: string } | { type: "step"; label: string } | { type: "result"; result: AiResult };

export interface FixRequest {
  finding: { ruleKey: string; severity: string; title: string; explanation: string; why: string; howToFix: string; file?: string; line?: number };
  projectName: string;
  /** The files the model can read (the finding's file first). */
  files: AiFile[];
  /** Every path in the project, so the model knows what exists. */
  allPaths: string[];
  /** Feedback from a failed check of an earlier attempt, if any. */
  retryNote?: string;
  /** Called once the model starts writing the changed files. */
  onWriting?: () => void;
  signal: AbortSignal;
}

export interface FixResult {
  explanation: string;
  risk: "low" | "medium" | "high";
  riskReason: string;
  /** Complete new content for each changed or new file. */
  files: AiFile[];
  model: string;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface AiProvider {
  reply(req: AiRequest): AsyncGenerator<AiEvent>;
  fix(req: FixRequest): Promise<FixResult>;
}

/** A failure whose message is safe to show to the user. */
export class AiError extends Error {
  constructor(
    public readonly code: "not_configured" | "refused" | "unavailable" | "bad_output" | "busy",
    message: string,
  ) {
    super(message);
    this.name = "AiError";
  }
}
