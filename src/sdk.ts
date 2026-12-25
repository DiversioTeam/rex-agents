import assert from "node:assert/strict";
import { createDeclarativeAdapter } from "./adapters/declarative.js";
import {
  compareSemverDesc,
  extractProcessTokens,
  getDangerousArgsEnvVar,
  getUserConfigPath,
  isExecutableFile,
  listOpenFilesForProcessTree,
  matchProcessInHierarchy,
  parseArgOverrideString,
  resolveDangerousModeFlags,
  resolveHarnessBinary,
} from "./adapters/helpers.js";
import type {
  BlockInspectionSnapshot,
  ComposerSnapshot,
  DangerousModeCapability,
  DeclarativeAdapterManifest,
  DetectedHarness,
  HarnessAdapter,
  HarnessCapabilities,
  HeadlessExecOptions,
  HeadlessExecPlan,
  InteractiveLaunchOptions,
  InteractiveLaunchPlan,
  NormalizedTurn,
  ResolvedBinary,
  ScreenClassification,
  TranscriptReadResult,
  TranscriptRef,
} from "./adapters/types.js";

/**
 * Identity helper for authoring typed `HarnessAdapter` implementations with full autocomplete.
 */
export function defineHarnessAdapter(adapter: HarnessAdapter): HarnessAdapter {
  return adapter;
}

export interface AdapterConformanceFixture {
  matchingProcessSnapshot: BlockInspectionSnapshot;
  nonMatchingProcessSnapshot: BlockInspectionSnapshot;
  sampleTranscriptRef?: TranscriptRef;
  expectedMinTurns?: number;
  readyScreenSample: string;
  draftScreenSample?: string;
  blockedScreenSample?: string;
  reply?: { requestId: string; sinceCursor: Record<string, unknown>; markdown: string };
}

/**
 * Reusable conformance suite for built-in and community-contributed `HarnessAdapter`s.
 */
export function verifyAdapterConformance(
  adapter: HarnessAdapter,
  fixture: AdapterConformanceFixture,
): void {
  assert.match(adapter.id, /^[a-z0-9][a-z0-9_-]{0,31}$/, "adapter.id must be lowercase slug");
  assert.ok(adapter.displayName.length > 0, "adapter.displayName must be non-empty");

  const hit = adapter.detectProcess(fixture.matchingProcessSnapshot);
  assert.ok(hit, `${adapter.id}.detectProcess must match matchingProcessSnapshot`);
  assert.equal(hit.adapterId, adapter.id);

  const miss = adapter.detectProcess(fixture.nonMatchingProcessSnapshot);
  assert.equal(miss, null, `${adapter.id}.detectProcess must return null on unrelated processes`);

  const screenClass = adapter.classifyScreen(fixture.readyScreenSample);
  assert.equal(screenClass.state, "ready", "Expected a ready editor");
  assert.equal(screenClass.hasUnsentDraft, false, "Expected an empty editor");
  if (fixture.draftScreenSample !== undefined) {
    assert.ok(adapter.classifyScreen(fixture.draftScreenSample).hasUnsentDraft, "Draft missed");
  }
  if (fixture.blockedScreenSample !== undefined) {
    assert.equal(adapter.classifyScreen(fixture.blockedScreenSample).state, "dialog_blocked");
  }
  if (fixture.reply) {
    assert.ok(fixture.sampleTranscriptRef, "Reply fixtures require a transcript");
    const { requestId, sinceCursor, markdown } = fixture.reply;
    const reply = adapter.readTranscript(fixture.sampleTranscriptRef, { requestId, sinceCursor });
    assert.equal(reply.matchedRequestTurnSeen, true, "Request was not correlated");
    assert.ok(reply.matchedReplyFinalized ?? (reply.isIdle && !reply.hasPendingSubagents));
    assert.equal(reply.matchedReplyMarkdown, markdown);
    const miss = adapter.readTranscript(fixture.sampleTranscriptRef, { requestId: "unrelated-" + requestId, sinceCursor });
    assert.ok(!miss.matchedRequestTurnSeen && !miss.matchedReplyMarkdown, "Unrelated request matched");
  }

  if (fixture.sampleTranscriptRef) {
    const tx = adapter.readTranscript(fixture.sampleTranscriptRef);
    assert.ok(Array.isArray(tx.turns), "readTranscript must return turns array");
    if (fixture.expectedMinTurns !== undefined) {
      assert.ok(
        tx.turns.length >= fixture.expectedMinTurns,
        `Expected >= ${fixture.expectedMinTurns} turns, got ${tx.turns.length}`,
      );
    }
  }
}

export { checkAdapterFile } from "./adapters/registry.js";

export {
  compareSemverDesc,
  createDeclarativeAdapter,
  extractProcessTokens,
  getDangerousArgsEnvVar,
  getUserConfigPath,
  isExecutableFile,
  listOpenFilesForProcessTree,
  matchProcessInHierarchy,
  parseArgOverrideString,
  resolveDangerousModeFlags,
  resolveHarnessBinary,
};

export type {
  BlockInspectionSnapshot,
  ComposerSnapshot,
  DangerousModeCapability,
  DeclarativeAdapterManifest,
  DetectedHarness,
  HarnessAdapter,
  HarnessCapabilities,
  HeadlessExecOptions,
  HeadlessExecPlan,
  InteractiveLaunchOptions,
  InteractiveLaunchPlan,
  NormalizedTurn,
  ResolvedBinary,
  ScreenClassification,
  TranscriptReadResult,
  TranscriptRef,
};
