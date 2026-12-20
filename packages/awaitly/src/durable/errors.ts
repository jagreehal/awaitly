import { err } from "../core";
import type { Err } from "../core";

/**
 * Error returned when workflow cannot resume due to version mismatch.
 * Indicates the stored state was created with a different workflow version.
 * Fail-fast contract: bump version when you change step keys, order, or outputs.
 */
export type VersionMismatchError = {
  type: "VERSION_MISMATCH";
  /** Workflow execution ID */
  workflowId: string;
  /** Version stored in persisted state */
  storedVersion: number;
  /** Version requested by this run */
  requestedVersion: number;
  /** Guidance message with suggested actions */
  message: string;
  /** Use requestedVersion. */
  currentVersion?: number;
};

/**
 * Error returned when workflow execution is rejected due to concurrent run.
 */
export type ConcurrentExecutionError = {
  type: "CONCURRENT_EXECUTION";
  /** The workflow ID that is already running */
  workflowId: string;
  /** Guidance message */
  message: string;
  /**
   * Distinguishes in-process (same store object) from cross-process (lock held).
   * Enables debuggability and branching without parsing the message.
   */
  reason?: "in-process" | "cross-process";
};

/**
 * Error returned when a persistence store operation fails.
 */
export type PersistenceError = {
  type: "PERSISTENCE_ERROR";
  /** The operation that failed */
  operation: "load" | "save" | "delete";
  /** The workflow ID */
  workflowId: string;
  /** The underlying error */
  cause: unknown;
  /** Guidance message */
  message: string;
};

/**
 * Type guard to check if an error is a VersionMismatchError.
 */
export function isVersionMismatch(error: unknown): error is VersionMismatchError {
  return (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "VERSION_MISMATCH"
  );
}

/**
 * Type guard to check if an error is a ConcurrentExecutionError.
 */
export function isConcurrentExecution(error: unknown): error is ConcurrentExecutionError {
  return (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "CONCURRENT_EXECUTION"
  );
}

/**
 * Type guard to check if an error is a PersistenceError.
 */
export function isPersistenceError(error: unknown): error is PersistenceError {
  return (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "PERSISTENCE_ERROR"
  );
}

/**
 * Error returned when a workflow's lease expires mid-execution.
 * Indicates the lock was lost and another process may have reclaimed the workflow.
 */
export type LeaseExpiredError = {
  type: "LEASE_EXPIRED";
  /** The workflow ID whose lease expired */
  workflowId: string;
  /** Guidance message */
  message: string;
};

/**
 * Type guard to check if an error is a LeaseExpiredError.
 */
export function isLeaseExpired(error: unknown): error is LeaseExpiredError {
  return (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "LEASE_EXPIRED"
  );
}

/**
 * Error returned when an idempotency key is reused with different input.
 */
export type IdempotencyConflictError = {
  type: "IDEMPOTENCY_CONFLICT";
  idempotencyKey: string;
  workflowId: string;
  message: string;
};

export function isIdempotencyConflict(error: unknown): error is IdempotencyConflictError {
  return (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "IDEMPOTENCY_CONFLICT"
  );
}

const ownLeaseErrors = new WeakSet<LeaseExpiredError>();

export function leaseExpired(workflowId: string): Err<LeaseExpiredError> {
  const error: LeaseExpiredError = {
    type: "LEASE_EXPIRED",
    workflowId,
    message: `Lease expired for workflow '${workflowId}' during execution. The workflow may have been reclaimed by another process.`,
  };

  ownLeaseErrors.add(error);

  return err(error);
}

/** Whether `error` says that run `workflowId` lost its lease. A dep can return an error that looks the same. */
export const hasLostLease = (workflowId: string, error: LeaseExpiredError): boolean =>
  ownLeaseErrors.has(error) && error.workflowId === workflowId;
