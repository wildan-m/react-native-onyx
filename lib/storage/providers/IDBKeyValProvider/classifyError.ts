import type {ValueOf} from 'type-fest';
import {StorageErrorClass, getErrorParts} from '../../errors';

/**
 * Classifies an IndexedDB write failure into the shared storage taxonomy (lib/storage/errors.ts).
 * Matching is done on the lowercased error name and message. This is the IndexedDB engine's own
 * dialect — it is NOT shared with other engines.
 */
function classifyIDBError(error: unknown): ValueOf<typeof StorageErrorClass> {
    const {name, message} = getErrorParts(error);

    // Non-serializable data passed to IDBObjectStore.put — retrying is futile.
    if (message.includes("failed to execute 'put' on 'idbobjectstore'")) {
        return StorageErrorClass.INVALID_DATA;
    }

    // A queued File/Blob whose backing bytes are gone — the source OS file was modified, deleted, or
    // renamed after being picked, so the structured clone fails at write time. Chromium reports it as
    // InvalidBlob (Windows) or IOError (macOS). Retrying re-reads the same dead blob and can never succeed.
    if (message.includes('failed to write blobs')) {
        return StorageErrorClass.INVALID_DATA;
    }

    // Browser quota exceeded.
    if (name.includes('quotaexceedederror') || message.includes('quotaexceedederror')) {
        return StorageErrorClass.CAPACITY;
    }

    // Backing-store corruption (Chromium LevelDB). Recoverable only via a budgeted reopen.
    if (message.includes('internal error opening backing store')) {
        return StorageErrorClass.FATAL;
    }

    // ConstraintError ("Key already exists in the object store"). Every Onyx write goes through
    // IDBObjectStore.put(), which is an upsert and never key-checks, and the keyvaluepairs store has
    // no indexes and no key generator — so per spec this error is unreachable from our writes. When
    // an engine emits it anyway, its backing-store key metadata is inconsistent (put misbehaving as
    // add), which is the corruption family: retrying the same request on the same connection cannot
    // succeed, so route it to the connection layer's budgeted reopen instead of blind bounded retries.
    if (name.includes('constrainterror') || message.includes('key already exists in the object store')) {
        return StorageErrorClass.FATAL;
    }

    // Transient connection/transport failures — the cached connection is stale and a reopen fixes it:
    // - InvalidStateError: connection closed between getDB() resolving and db.transaction().
    // - AbortError: write transaction aborted (connection close / versionchange / sibling abort).
    // - Safari/WebKit IDB server termination for backgrounded tabs.
    if (
        name.includes('invalidstateerror') ||
        name.includes('aborterror') ||
        message.includes('connection to indexed database server lost') ||
        message.includes('connection is closing') ||
        // This is related to https://github.com/Expensify/react-native-onyx/pull/796 — remove this comment when #796 is merged.
        message.includes('idb write transaction aborted without an error')
    ) {
        return StorageErrorClass.TRANSIENT;
    }

    return StorageErrorClass.UNKNOWN;
}

export default classifyIDBError;
