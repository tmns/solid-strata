/** minimal promise-based indexeddb primitives for the session cache. the
 * wrapper deliberately exposes transactions rather than a query abstraction:
 * cache snapshots are written and cleared as one atomic unit. */
export function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('indexeddb request failed'))
  })
}

export function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('indexeddb transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('indexeddb transaction aborted'))
  })
}

export function openIdbDatabase(
  name: string,
  version: number,
  upgrade: (db: IDBDatabase, oldVersion: number, newVersion: number | null) => void,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version)
    request.onupgradeneeded = (event) => upgrade(request.result, event.oldVersion, event.newVersion)
    request.onsuccess = () => {
      const db = request.result
      // a deleteDatabase privacy wipe in another tab is blocked until open
      // connections close. closing on versionchange lets the wipe complete.
      db.onversionchange = () => db.close()
      resolve(db)
    }
    request.onerror = () => reject(request.error ?? new Error('indexeddb open failed'))
    request.onblocked = () => reject(new Error('indexeddb open blocked'))
  })
}

export async function deleteIdbDatabase(name: string, timeoutMs = 1500): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    const timer = setTimeout(() => reject(new Error('indexeddb delete blocked')), timeoutMs)
    request.onsuccess = () => {
      clearTimeout(timer)
      resolve()
    }
    request.onerror = () => {
      clearTimeout(timer)
      reject(request.error ?? new Error('indexeddb delete failed'))
    }
    request.onblocked = () => {
      // open tabs are expected to close through their versionchange handlers;
      // the timeout above is the honesty boundary instead of hanging sign-out.
    }
  })
}
