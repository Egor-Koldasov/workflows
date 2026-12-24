import type { Device } from "../../core/src/tools.ts";
import type { RecordEntry } from "../../core/src/journal.ts";

export type Scenario = {
  id: string;
  suite: "ranking" | "visibility" | "prefix";
  candidate: "current" | "general" | "baseline";
  question: string;
  makeDevice?: () => Device;
  setup?: "checkpoint" | "failed" | "tool";
};
export type Attempt = {
  step: number;
  retry: number;
  wire?: { input: string; prior: string; settings: string };
  purpose: string;
  request: { input: unknown[]; [key: string]: unknown };
  trace?: string;
  span?: string;
  http?: number;
  outcome?: string;
  error?: string;
  input?: number;
  cached?: number;
  written?: number;
  output?: number;
  ms: number;
  response?: unknown;
};
export type Action = { name: string; args: unknown; output: unknown };
export type Trial = {
  id: string;
  candidate: string;
  suite: string;
  status: "ok" | "timeout" | "error" | "limit";
  final: string;
  actions: Action[];
  attempts: Attempt[];
  history?: RecordEntry[];
  setup?: unknown;
  error?: string;
};
export type Grade = {
  score: number | null;
  label: string;
  explanation: string;
  metrics?: Record<string, number>;
};
