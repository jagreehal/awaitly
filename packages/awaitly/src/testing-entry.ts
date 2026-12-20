/**
 * awaitly/testing
 *
 * Deterministic workflow testing: mock steps, control timing, and
 * snapshot workflow execution for reproducible tests.
 *
 * @example
 * ```typescript
 * import { createWorkflowHarness, createMockFn, okOutcome } from 'awaitly/testing';
 *
 * const mockFetchUser = createMockFn<typeof fetchUser>();
 * mockFetchUser.mockResolvedValue(okOutcome({ id: '1', name: 'Test' }));
 *
 * const harness = createWorkflowHarness({ fetchUser: mockFetchUser });
 *
 * const result = await harness.run(async ({ step }) => {
 *   const user = await step('fetchUser', () => mockFetchUser('1'));
 *   return user;
 * });
 *
 * expect(mockFetchUser).toHaveBeenCalledWith('1');
 * ```
 */

export {
  // Types
  type ScriptedOutcome,
  type ThrowOutcome,
  type StepInvocation,
  type AssertionResult,
  type TestHarnessOptions,
  type MockStep,
  type WorkflowHarness,
  type MockFunction,
  type WorkflowSnapshot,
  type CompensationInvocation,
  type SagaHarness,
  type MockSagaContext,
  type SagaStepOptions,
  type EventAssertionOptions,

  // Test Harness
  createWorkflowHarness,
  createSagaHarness,

  // Mock Factories
  createMockFn,

  // Snapshot Testing
  createSnapshot,
  compareSnapshots,

  // Test Utilities
  createTestClock,
  type TestClock,
  okOutcome,
  errOutcome,
  throwOutcome,

  // Event Assertion Helpers
  assertEventSequence,
  assertEventEmitted,
  assertEventNotEmitted,

  // Result Assertions (throw on failure, provide type narrowing)
  expectOk,
  expectErr,
  unwrapOk,
  unwrapErr,
  unwrapOkAsync,
  unwrapErrAsync,

  // Debug Helpers
  formatResult,
  formatEvent,
  formatEvents,

  // Simple Test Runner
  testWorkflow,
  type TestWorkflowResult,
  type TestWorkflowOptions,
  type TestStepResult,
} from "./testing";

// Every path through a workflow
export {
  exploreWorkflow,
  type DepOutcomes,
  type ExploreContext,
  type ExploreOptions,
  type ExploredCall,
  type ExploredDeps,
  type ExploredRun,
} from "./testing/explore";

export type { Share, Shareable } from "./testing/explore-calls";

export type { Crashable } from "./testing/explore-process";

// Store Conformance — the contract every durable store adapter must satisfy.
export {
  durableStoreContract,
  supportsLock,
  type DurableStoreContractCase,
  type ContractStore,
} from "./testing/store-contract";
