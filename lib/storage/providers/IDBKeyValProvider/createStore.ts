import * as IDB from 'idb-keyval';
import type {UseStore} from 'idb-keyval';
import * as Logger from '../../../Logger';

// Shared budget for IDB heal attempts — mirrors Dexie's PR1398_maxLoop pattern.
// Both init-time (`UnknownError` from `indexedDB.open`) and mid-session
// (backing-store / `InvalidStateError` during a transaction) heal attempts
// pull from this single counter. Resets to MAX after any successful
// `executeTransaction`, so a healthy session can absorb multiple separate
// transient incidents.
const MAX_HEAL_ATTEMPTS = 3;

function isBackingStoreError(error: unknown): boolean {
    return error instanceof DOMException && error.name === 'UnknownError' && error.message.includes('Internal error opening backing store');
}

// This is a copy of the createStore function from idb-keyval, we need a custom implementation
// because we need to create the database manually in order to ensure that the store exists before we use it.
// If the store does not exist, idb-keyval will throw an error
// source: https://github.com/jakearchibald/idb-keyval/blob/9d19315b4a83897df1e0193dccdc29f78466a0f3/src/index.ts#L12
function createStore(dbName: string, storeName: string): UseStore {
    let dbp: Promise<IDBDatabase> | undefined;
    let healAttemptsRemaining = MAX_HEAL_ATTEMPTS;

    const attachHandlers = (db: IDBDatabase) => {
        // Browsers may close idle IDB connections at any time, especially Safari.
        // We clear the cached promise so the next operation opens a fresh connection.
        // https://developer.mozilla.org/en-US/docs/Web/API/IDBDatabase/close_event
        // eslint-disable-next-line no-param-reassign
        db.onclose = () => {
            Logger.logInfo('IDB connection closed by browser', {dbName, storeName});
            dbp = undefined;
        };

        // When another tab triggers a DB version upgrade, we must close the connection
        // to unblock the upgrade; otherwise the other tab's open request hangs indefinitely.
        // https://developer.mozilla.org/en-US/docs/Web/API/IDBDatabase/versionchange_event
        // eslint-disable-next-line no-param-reassign
        db.onversionchange = () => {
            Logger.logInfo('IDB connection closing due to version change', {dbName, storeName});
            db.close();
            dbp = undefined;
        };
    };

    // Promisified indexedDB.open with init-time heal: on UnknownError /
    // "Internal error opening backing store", retry up to the remaining heal budget.
    // Optional `version` is forwarded only when defined, matching the original calls.
    const openWithHealing = (version?: number): Promise<IDBDatabase> => {
        const openRequest = version === undefined ? indexedDB.open(dbName) : indexedDB.open(dbName, version);
        openRequest.onupgradeneeded = () => {
            const upgradedDb = openRequest.result;
            if (upgradedDb.objectStoreNames.contains(storeName)) {
                return;
            }
            upgradedDb.createObjectStore(storeName);
        };

        return IDB.promisifyRequest<IDBDatabase>(openRequest).catch((error) => {
            if (!isBackingStoreError(error) || healAttemptsRemaining <= 0) {
                throw error;
            }
            healAttemptsRemaining -= 1;
            Logger.logInfo('IDB heal: UnknownError on open, retrying', {dbName, storeName, attemptsRemaining: healAttemptsRemaining});
            return openWithHealing(version);
        });
    };

    const getDB = () => {
        if (dbp) return dbp;
        dbp = openWithHealing();
        dbp.then(
            attachHandlers,
            // eslint-disable-next-line @typescript-eslint/no-empty-function
            () => {},
        );
        return dbp;
    };

    // Ensures the store exists in the DB. If missing, bumps the version to trigger
    // onupgradeneeded, recreates the store, and returns a promise to the new DB.
    const verifyStoreExists = (db: IDBDatabase) => {
        if (db.objectStoreNames.contains(storeName)) {
            return db;
        }

        Logger.logInfo(`Store ${storeName} does not exist in database ${dbName}.`);
        const nextVersion = db.version + 1;
        db.close();

        dbp = openWithHealing(nextVersion);
        // eslint-disable-next-line @typescript-eslint/no-empty-function
        dbp.then(attachHandlers, () => {});
        return dbp;
    };

    function executeTransaction<T>(txMode: IDBTransactionMode, callback: (store: IDBObjectStore) => T | PromiseLike<T>): Promise<T> {
        return getDB()
            .then(verifyStoreExists)
            .then((db) => callback(db.transaction(storeName, txMode).objectStore(storeName)));
    }

    // Wraps executeTransaction with mid-session heal:
    //   - on backing-store UnknownError: clear cached connection, decrement budget, retry
    //   - on InvalidStateError (connection closed between getDB() and db.transaction()):
    //     same close+reopen pattern, also drawn from the shared budget so transient state
    //     errors and backing-store errors don't independently exhaust retries
    // On any successful resolution the budget is replenished to MAX_HEAL_ATTEMPTS.
    function executeWithHealing<T>(txMode: IDBTransactionMode, callback: (store: IDBObjectStore) => T | PromiseLike<T>): Promise<T> {
        return executeTransaction(txMode, callback).then(
            (result) => {
                healAttemptsRemaining = MAX_HEAL_ATTEMPTS;
                return result;
            },
            (error) => {
                const isInvalidState = error instanceof DOMException && error.name === 'InvalidStateError';
                const isHealable = isBackingStoreError(error) || isInvalidState;
                if (!isHealable || healAttemptsRemaining <= 0) {
                    throw error;
                }
                healAttemptsRemaining -= 1;
                Logger.logInfo('IDB heal: error during operation — attempting close + reopen', {
                    dbName,
                    storeName,
                    txMode,
                    errorName: error instanceof DOMException ? error.name : undefined,
                    attemptsRemaining: healAttemptsRemaining,
                });
                dbp = undefined;
                return executeWithHealing(txMode, callback);
            },
        );
    }

    return executeWithHealing;
}

export default createStore;
