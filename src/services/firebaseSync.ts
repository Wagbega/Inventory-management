import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  runTransaction,
  collection,
  doc,
  setDoc,
  getDoc,
  getDocs,
  deleteDoc,
  onSnapshot,
  getDocFromServer,
  writeBatch,
  query,
  orderBy,
  limit,
  serverTimestamp,
  Timestamp,
  Firestore,
} from 'firebase/firestore';
import {
  InventoryItem,
  StockMovement,
  DailyExpense,
  BankDeposit,
  SalesRepDispatch,
  AppUser,
  SupervisorPresence,
  ActivityEvent,
  ActiveDeviceSession,
  CreditCustomerPayment,
  CrateReturn,
  ReceiptData,
  PurchaseOrder,
  Supplier,
  AppSettings,
} from '../types';
import firebaseConfig from '../../firebase-applet-config.json';

// Initialize or reuse Firebase App
const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

// Initialize Firestore with persistent IndexedDB local cache + multi-tab manager
function initFirestoreWithCache(): Firestore {
  const settings = {
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager(),
    }),
  };
  try {
    return firebaseConfig.firestoreDatabaseId
      ? initializeFirestore(app, settings, firebaseConfig.firestoreDatabaseId)
      : initializeFirestore(app, settings);
  } catch {
    return firebaseConfig.firestoreDatabaseId
      ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
      : getFirestore(app);
  }
}

export const db: Firestore = initFirestoreWithCache();

export function getFirebaseConfig() {
  return firebaseConfig;
}

/**
 * Validates connection to the Firestore server instance
 */
export async function testFirestoreConnection(): Promise<{ success: boolean; message: string }> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return { success: true, message: 'Connected to Firestore successfully.' };
  } catch (err: any) {
    if (err?.code === 'unavailable' || err?.message?.includes('the client is offline')) {
      return { success: false, message: 'Client is offline or database is unreachable.' };
    }
    // Any other permission / doc-not-found response means connection succeeded
    return { success: true, message: 'Firestore is reachable and active.' };
  }
}

/**
 * Helper to recursively remove undefined keys from objects and array elements before writing to Firestore
 */
function sanitizeValue(val: any): any {
  if (val === undefined) return undefined;
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeValue(item)).filter((item) => item !== undefined);
  }
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== undefined) {
      clean[k] = sanitizeValue(v);
    }
  }
  return clean;
}

function sanitizeForFirestore<T extends Record<string, any>>(obj: T): Record<string, any> {
  return sanitizeValue(obj) as Record<string, any>;
}

// --- Firestore Server Clock Synchronization (Zero Extra Reads/Writes) ---

const SERVER_CLOCK_OFFSET_KEY = 'win_inv_server_clock_offset_ms';
const SERVER_CLOCK_JITTER_THRESHOLD_MS = 5000;
const SERVER_CLOCK_MAX_RTT_MS = 120000;

let serverClockOffsetMs: number = (() => {
  try {
    const raw = localStorage.getItem(SERVER_CLOCK_OFFSET_KEY);
    if (!raw) return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
})();

export function getServerClockOffsetMs(): number {
  return serverClockOffsetMs;
}

/**
 * Returns the current Unix epoch in milliseconds adjusted for any detected offset
 * between the local device clock and Firestore's authoritative server clock.
 */
export function getSyncedNowMs(): number {
  return Date.now() + serverClockOffsetMs;
}

/**
 * Returns a standardized UTC ISO instant aligned with Firestore server time.
 */
export function getSyncedNowIso(): string {
  return new Date(getSyncedNowMs()).toISOString();
}

function updateServerClockOffset(offsetMs: number): void {
  const normalized = Math.abs(offsetMs) < SERVER_CLOCK_JITTER_THRESHOLD_MS ? 0 : Math.round(offsetMs);
  if (normalized === serverClockOffsetMs) return;
  serverClockOffsetMs = normalized;
  try {
    localStorage.setItem(SERVER_CLOCK_OFFSET_KEY, String(normalized));
  } catch {}
}

function withServerWriteMeta<T extends Record<string, any>>(payload: T): Record<string, any> {
  return {
    ...sanitizeForFirestore(payload),
    _serverUpdatedAt: serverTimestamp(),
    _clientWrittenMs: Date.now(),
    _clientWrittenDeviceId: getOrCreateLocalDeviceId(),
  };
}

function stripServerWriteMeta<T extends Record<string, any>>(
  raw: Record<string, any>,
  isConfirmedServerEcho = false
): T {
  if (!raw || typeof raw !== 'object') return raw as T;
  const {
    _serverUpdatedAt,
    _clientWrittenMs,
    _clientWrittenDeviceId,
    ...cleanData
  } = raw;

  if (
    isConfirmedServerEcho &&
    _clientWrittenDeviceId === getOrCreateLocalDeviceId() &&
    typeof _clientWrittenMs === 'number' &&
    _serverUpdatedAt &&
    typeof (_serverUpdatedAt as Timestamp).toMillis === 'function'
  ) {
    const nowRawMs = Date.now();
    const rttMs = nowRawMs - _clientWrittenMs;
    if (rttMs >= 0 && rttMs <= SERVER_CLOCK_MAX_RTT_MS) {
      const serverMs = (_serverUpdatedAt as Timestamp).toMillis();
      const estimatedLocalAtWriteMs = _clientWrittenMs + rttMs / 2;
      updateServerClockOffset(serverMs - estimatedLocalAtWriteMs);
    }
  }

  return cleanData as T;
}

function extractCleanDocData<T extends { id?: string }>(
  docSnap: { id: string; data: () => any },
  isConfirmedServerEcho = false
): T {
  const raw = (docSnap.data() || {}) as Record<string, any>;
  const clean = stripServerWriteMeta<T>(raw, isConfirmedServerEcho);
  return {
    ...clean,
    id: docSnap.id || clean.id,
  } as T;
}

// --- Persistent Offline Outbox Engine (Survives app restarts & power loss) ---

export const OFFLINE_OUTBOX_STORAGE_KEY = 'win_inv_offline_outbox';
export const LAST_SYNC_CHECK_STORAGE_KEY = 'win_inv_last_sync_timestamp';

export interface OfflineOutboxOperation {
  id: string;
  opType: 'upsert' | 'delete' | 'stock_delta';
  collection: string;
  docId: string;
  label?: string;
  payload?: Record<string, any>;
  delta?: number;
  opId?: string;
  updatedAt: string;
  lastRestocked?: string;
  createdAt: string;
}

type OutboxListener = (operations: OfflineOutboxOperation[]) => void;
const outboxListeners = new Set<OutboxListener>();
let outboxFlushPromise: Promise<{
  flushed: number;
  remaining: number;
  offline: boolean;
}> | null = null;

export function getOfflineOutbox(): OfflineOutboxOperation[] {
  try {
    const raw = localStorage.getItem(OFFLINE_OUTBOX_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function getPendingOutboxCount(): number {
  return getOfflineOutbox().length;
}

export function getPendingOutboxDocIds(collectionName: string): Set<string> {
  const ids = new Set<string>();
  for (const op of getOfflineOutbox()) {
    if (op.collection === collectionName) {
      ids.add(op.docId);
    }
  }
  return ids;
}

function writeOfflineOutbox(ops: OfflineOutboxOperation[]): void {
  try {
    if (ops.length === 0) {
      localStorage.removeItem(OFFLINE_OUTBOX_STORAGE_KEY);
    } else {
      localStorage.setItem(OFFLINE_OUTBOX_STORAGE_KEY, JSON.stringify(ops));
    }
  } catch (err) {
    console.warn('[OfflineOutbox] Failed to persist outbox:', err);
  }
  outboxListeners.forEach((cb) => {
    try {
      cb(ops);
    } catch {}
  });
}

export function subscribeToOfflineOutbox(listener: OutboxListener): () => void {
  outboxListeners.add(listener);
  listener(getOfflineOutbox());
  return () => {
    outboxListeners.delete(listener);
  };
}

function enqueueOfflineOperation(
  op: Omit<OfflineOutboxOperation, 'id' | 'createdAt'>
): OfflineOutboxOperation {
  const queue = getOfflineOutbox();
  const now = getSyncedNowIso();

  if (op.opType === 'stock_delta') {
    const existingUpsertIdx = queue.findIndex(
      (q) => q.opType === 'upsert' && q.collection === op.collection && q.docId === op.docId
    );
    if (existingUpsertIdx >= 0 && queue[existingUpsertIdx].payload) {
      const existingOp = queue[existingUpsertIdx];
      const nextQty = Math.max(0, (Number(existingOp.payload!.quantity) || 0) + (op.delta || 0));
      queue[existingUpsertIdx] = {
        ...existingOp,
        payload: {
          ...existingOp.payload,
          quantity: nextQty,
          updatedAt: op.updatedAt,
          ...(op.lastRestocked ? { lastRestocked: op.lastRestocked } : {}),
        },
        updatedAt: op.updatedAt,
      };
      writeOfflineOutbox(queue);
      return queue[existingUpsertIdx];
    }

    const deltaOp: OfflineOutboxOperation = {
      ...op,
      id: `outbox_delta_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      opId: op.opId || `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: now,
    };
    queue.push(deltaOp);
    writeOfflineOutbox(queue);
    return deltaOp;
  }

  // For full document upserts or deletes, coalesce older pending operations on the same document
  const filtered = queue.filter((q) => {
    if (q.collection !== op.collection || q.docId !== op.docId) return true;
    if (op.opType === 'delete') return false;
    // An explicit full item edit supersedes earlier deltas/upserts for that doc
    return false;
  });

  const newOp: OfflineOutboxOperation = {
    ...op,
    id: `outbox_${op.opType}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: now,
  };
  filtered.push(newOp);
  writeOfflineOutbox(filtered);
  return newOp;
}

function removeOutboxOperationById(id: string): void {
  const queue = getOfflineOutbox();
  const next = queue.filter((q) => q.id !== id);
  if (next.length !== queue.length) {
    writeOfflineOutbox(next);
  }
}

async function isFirestoreServerReachable(): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  try {
    await Promise.race([
      getDocFromServer(doc(db, 'test', 'connection')),
      new Promise((_, reject) => setTimeout(() => reject(new Error('offline-timeout')), 4000)),
    ]);
    return true;
  } catch (err: any) {
    if (
      err?.code === 'unavailable' ||
      err?.message?.includes('the client is offline') ||
      err?.message === 'offline-timeout'
    ) {
      return false;
    }
    // Permission / doc-not-found means server responded cleanly
    return true;
  }
}

function isNetworkUnavailableError(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  return (
    err?.code === 'unavailable' ||
    err?.code === 'deadline-exceeded' ||
    msg.includes('offline') ||
    msg.includes('network') ||
    msg.includes('timeout')
  );
}

/**
 * Flushes all persisted offline outbox operations to Firestore in order.
 * Safe to invoke repeatedly; concurrent calls share the active flush promise.
 */
export async function flushOfflineOutbox(): Promise<{
  flushed: number;
  remaining: number;
  offline: boolean;
}> {
  if (outboxFlushPromise) {
    return outboxFlushPromise;
  }

  outboxFlushPromise = (async () => {
    const initialQueue = getOfflineOutbox();
    if (initialQueue.length === 0) {
      return { flushed: 0, remaining: 0, offline: false };
    }

    const reachable = await isFirestoreServerReachable();
    if (!reachable) {
      return { flushed: 0, remaining: initialQueue.length, offline: true };
    }

    let flushed = 0;
    // Snapshot IDs to process; re-read before each item in case queue mutated concurrently
    const snapshotIds = initialQueue.map((op) => op.id);

    for (const opId of snapshotIds) {
      const currentOp = getOfflineOutbox().find((q) => q.id === opId);
      if (!currentOp) continue;

      try {
        await Promise.race([
          (async () => {
            const docRef = doc(db, currentOp.collection, currentOp.docId);
            if (currentOp.opType === 'upsert' && currentOp.payload) {
              await setDoc(docRef, withServerWriteMeta(currentOp.payload), { merge: true });
            } else if (currentOp.opType === 'delete') {
              await deleteDoc(docRef);
            } else if (currentOp.opType === 'stock_delta') {
              const delta = Number(currentOp.delta) || 0;
              const token = currentOp.opId || currentOp.id;
              await runTransaction(db, async (tx) => {
                const snap = await tx.get(docRef);
                if (snap.exists()) {
                  const data = snap.data() as Record<string, any>;
                  const recentOps: string[] = Array.isArray(data.recentDeltaOps)
                    ? data.recentDeltaOps
                    : [];
                  if (recentOps.includes(token)) {
                    return; // Already applied on server
                  }
                  const currentQty = Number(data.quantity) || 0;
                  const nextQty = Math.max(0, currentQty + delta);
                  const remoteUpdatedMs = Date.parse(String(data.updatedAt || '')) || 0;
                  const opUpdatedMs = Date.parse(String(currentOp.updatedAt || '')) || 0;
                  const commitIso = new Date(
                    Math.max(getSyncedNowMs(), remoteUpdatedMs + 1, opUpdatedMs + 1)
                  ).toISOString();
                  const updateFields: Record<string, any> = {
                    quantity: nextQty,
                    updatedAt: commitIso,
                    recentDeltaOps: [...recentOps.slice(-24), token],
                    _serverUpdatedAt: serverTimestamp(),
                    _clientWrittenMs: Date.now(),
                    _clientWrittenDeviceId: getOrCreateLocalDeviceId(),
                  };
                  if (currentOp.lastRestocked) {
                    updateFields.lastRestocked = currentOp.lastRestocked;
                  }
                  tx.update(docRef, updateFields);
                } else if (currentOp.payload) {
                  tx.set(
                    docRef,
                    withServerWriteMeta({
                      ...currentOp.payload,
                      recentDeltaOps: [token],
                    }),
                    { merge: true }
                  );
                }
              });
            }
          })(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('write-timeout')), 8000)
          ),
        ]);

        removeOutboxOperationById(currentOp.id);
        flushed++;
      } catch (err: any) {
        if (isNetworkUnavailableError(err)) {
          return {
            flushed,
            remaining: getOfflineOutbox().length,
            offline: true,
          };
        }
        console.warn('[OfflineOutbox] Operation skipped or failed:', currentOp, err);
      }
    }

    if (flushed > 0) {
      try {
        localStorage.setItem(LAST_SYNC_CHECK_STORAGE_KEY, getSyncedNowIso());
      } catch {}
    }

    return {
      flushed,
      remaining: getOfflineOutbox().length,
      offline: false,
    };
  })();

  try {
    return await outboxFlushPromise;
  } finally {
    outboxFlushPromise = null;
  }
}

async function queueAndSyncOperation(
  op: Omit<OfflineOutboxOperation, 'id' | 'createdAt'>
): Promise<void> {
  enqueueOfflineOperation(op);
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    await flushOfflineOutbox();
  }
}

/**
 * Save or update a single inventory item to cloud Firestore (via persistent offline outbox)
 */
export async function saveItemToFirestore(item: InventoryItem): Promise<void> {
  const payload = sanitizeForFirestore({
    ...item,
    updatedAt: item.updatedAt || getSyncedNowIso(),
  });
  await queueAndSyncOperation({
    opType: 'upsert',
    collection: 'items',
    docId: item.id,
    label: `Item: ${item.name}`,
    payload,
    updatedAt: payload.updatedAt,
  });
}

/**
 * Atomically adjusts a single item's stock quantity via the offline outbox & Firestore transaction
 */
export async function adjustItemStockDeltaInFirestore(
  updatedItem: InventoryItem,
  delta: number,
  lastRestocked?: string
): Promise<void> {
  const updatedAt = updatedItem.updatedAt || getSyncedNowIso();
  await queueAndSyncOperation({
    opType: 'stock_delta',
    collection: 'items',
    docId: updatedItem.id,
    label: `Stock ${delta >= 0 ? `+${delta}` : delta}: ${updatedItem.name}`,
    delta,
    payload: sanitizeForFirestore({ ...updatedItem, updatedAt }),
    updatedAt,
    lastRestocked,
  });
}

/**
 * Atomically adjusts multiple items' stock quantities via the offline outbox & Firestore transactions
 */
export async function adjustItemsStockDeltaBatchInFirestore(
  adjustments: Array<{ item: InventoryItem; delta: number; lastRestocked?: string }>
): Promise<number> {
  if (!adjustments || adjustments.length === 0) return 0;
  for (const adj of adjustments) {
    const updatedAt = adj.item.updatedAt || getSyncedNowIso();
    enqueueOfflineOperation({
      opType: 'stock_delta',
      collection: 'items',
      docId: adj.item.id,
      label: `Stock ${adj.delta >= 0 ? `+${adj.delta}` : adj.delta}: ${adj.item.name}`,
      delta: adj.delta,
      payload: sanitizeForFirestore({ ...adj.item, updatedAt }),
      updatedAt,
      lastRestocked: adj.lastRestocked,
    });
  }
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    await flushOfflineOutbox();
  }
  return adjustments.length;
}

/**
 * Save multiple updated inventory items to Firestore via outbox, preserving timestamps
 */
export async function saveItemsBatchToFirestore(items: InventoryItem[]): Promise<number> {
  if (!items || items.length === 0) return 0;
  for (const item of items) {
    const updatedAt = item.updatedAt || getSyncedNowIso();
    enqueueOfflineOperation({
      opType: 'upsert',
      collection: 'items',
      docId: item.id,
      label: `Item: ${item.name}`,
      payload: sanitizeForFirestore({ ...item, updatedAt }),
      updatedAt,
    });
  }
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    await flushOfflineOutbox();
  }
  return items.length;
}

/**
 * Timestamp-safe merge between local items and remote Firestore items.
 * Never overwrites a newer local record or a pending offline outbox item with stale cloud data.
 */
export function mergeRemoteItemsByTimestamp(
  currentItems: InventoryItem[],
  remoteItems: InventoryItem[],
  deletedIds: Set<string>,
  pendingOutboxIds?: Set<string>
): {
  merged: InventoryItem[];
  hasChanges: boolean;
  localNewerItems: InventoryItem[];
} {
  const map = new Map<string, InventoryItem>();
  currentItems.forEach((it) => {
    if (!deletedIds.has(it.id)) {
      map.set(it.id, it);
    }
  });

  let hasChanges = false;
  const localNewerItems: InventoryItem[] = [];

  const toMillis = (iso?: string): number => {
    if (!iso) return 0;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? 0 : ms;
  };

  remoteItems.forEach((remote) => {
    if (deletedIds.has(remote.id)) return;
    if (pendingOutboxIds?.has(remote.id)) return;

    const existing = map.get(remote.id);
    if (!existing) {
      map.set(remote.id, remote);
      hasChanges = true;
      return;
    }

    const localMs = toMillis(existing.updatedAt);
    const remoteMs = toMillis(remote.updatedAt);

    if (remoteMs > localMs) {
      map.set(remote.id, remote);
      hasChanges = true;
    } else if (localMs > remoteMs) {
      // Local record is strictly newer (e.g., deduction saved locally before outbox/sync)
      localNewerItems.push(existing);
    }
  });

  return {
    merged: hasChanges ? Array.from(map.values()) : currentItems,
    hasChanges,
    localNewerItems,
  };
}

/**
 * Delete an inventory item from cloud Firestore (via persistent offline outbox)
 */
export async function deleteItemFromFirestore(itemId: string): Promise<void> {
  await queueAndSyncOperation({
    opType: 'delete',
    collection: 'items',
    docId: itemId,
    label: `Delete item ${itemId}`,
    updatedAt: getSyncedNowIso(),
  });
}

/**
 * Upload all current local items to Firestore in batches
 */
export async function uploadAllItemsToFirestore(items: InventoryItem[]): Promise<number> {
  if (!items || items.length === 0) return 0;
  let count = 0;
  const chunkSize = 400; // Under Firestore's 500 limit
  const now = getSyncedNowIso();

  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    for (const item of chunk) {
      const ref = doc(db, 'items', item.id);
      batch.set(
        ref,
        withServerWriteMeta({ ...item, updatedAt: item.updatedAt || now }),
        { merge: true }
      );
      count++;
    }
    await batch.commit();
  }
  return count;
}

/**
 * Fetch all items once from Firestore
 */
export async function fetchRemoteItems(): Promise<InventoryItem[]> {
  const snap = await getDocs(collection(db, 'items'));
  const list: InventoryItem[] = [];
  const isConfirmedServer = !snap.metadata.fromCache;
  snap.forEach((d) => {
    list.push(extractCleanDocData<InventoryItem>(d, isConfirmedServer));
  });
  return list;
}

/**
 * Listen in real time to all inventory items in cloud Firestore.
 * Triggers callback immediately on initial load and whenever any remote Android/web client updates items.
 */
export function subscribeToRemoteItems(
  onItemsChange: (items: InventoryItem[]) => void,
  onError?: (err: Error) => void
): () => void {
  const itemsCol = collection(db, 'items');
  return onSnapshot(
    itemsCol,
    (snapshot) => {
      const remoteItems: InventoryItem[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        remoteItems.push(extractCleanDocData<InventoryItem>(d, isConfirmedServer));
      });
      onItemsChange(remoteItems);
    },
    (error) => {
      console.warn('[Firestore] Realtime sync listener warning:', error);
      if (onError) onError(error);
    }
  );
}

/**
 * Save an audit stock movement to Firestore (via persistent offline outbox)
 */
export async function saveMovementToFirestore(movement: StockMovement): Promise<void> {
  try {
    const payload = sanitizeForFirestore(movement);
    await queueAndSyncOperation({
      opType: 'upsert',
      collection: 'stock_movements',
      docId: movement.id,
      label: `Movement: ${movement.itemName} (${movement.quantityDelta >= 0 ? `+${movement.quantityDelta}` : movement.quantityDelta})`,
      payload,
      updatedAt: movement.timestamp || getSyncedNowIso(),
    });
  } catch (err) {
    console.warn('[Firestore] Failed to log stock movement:', err);
  }
}

/**
 * Delete a stock movement audit entry from Firestore (via persistent offline outbox)
 */
export async function deleteMovementFromFirestore(movementId: string): Promise<void> {
  try {
    await queueAndSyncOperation({
      opType: 'delete',
      collection: 'stock_movements',
      docId: movementId,
      label: `Delete movement ${movementId}`,
      updatedAt: getSyncedNowIso(),
    });
  } catch (err) {
    console.warn('[Firestore] Failed to delete stock movement:', err);
  }
}

/**
 * Upload all stock movements to Firestore in batches
 */
export async function uploadAllMovementsToFirestore(movements: StockMovement[]): Promise<number> {
  if (!movements || movements.length === 0) return 0;
  let count = 0;
  const chunkSize = 400;
  for (let i = 0; i < movements.length; i += chunkSize) {
    const chunk = movements.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    for (const mov of chunk) {
      const ref = doc(db, 'stock_movements', mov.id);
      batch.set(ref, withServerWriteMeta(mov), { merge: true });
      count++;
    }
    await batch.commit();
  }
  return count;
}

/**
 * Subscribe to real-time stock movements in Firestore
 */
export function subscribeToRemoteMovements(
  onMovementsChange: (movements: StockMovement[]) => void,
  onError?: (err: Error) => void
): () => void {
  const movQuery = query(
    collection(db, 'stock_movements'),
    orderBy('timestamp', 'desc'),
    limit(300)
  );
  return onSnapshot(
    movQuery,
    (snapshot) => {
      const remoteMovements: StockMovement[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        remoteMovements.push(extractCleanDocData<StockMovement>(d, isConfirmedServer));
      });
      remoteMovements.sort(
        (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      );
      onMovementsChange(remoteMovements);
    },
    (error) => {
      console.warn('[Firestore] Realtime stock movements listener warning:', error);
      if (onError) onError(error);
    }
  );
}

// --- POS Receipts & Sales Slips Sync ---

export async function saveReceiptToFirestore(receipt: ReceiptData): Promise<void> {
  try {
    const updatedAt = receipt.updatedAt || getSyncedNowIso();
    const payload = sanitizeForFirestore({
      ...receipt,
      updatedAt,
    });
    await queueAndSyncOperation({
      opType: 'upsert',
      collection: 'receipts',
      docId: receipt.id,
      label: `Receipt #${receipt.receiptNumber}`,
      payload,
      updatedAt,
    });
  } catch (err) {
    console.warn('[Firestore] Failed to save receipt:', err);
  }
}

export async function deleteReceiptFromFirestore(receiptId: string): Promise<void> {
  try {
    await queueAndSyncOperation({
      opType: 'delete',
      collection: 'receipts',
      docId: receiptId,
      label: `Delete receipt ${receiptId}`,
      updatedAt: getSyncedNowIso(),
    });
  } catch (err) {
    console.warn('[Firestore] Failed to delete receipt:', err);
  }
}

export async function uploadAllReceiptsToFirestore(receipts: ReceiptData[]): Promise<number> {
  if (!receipts || receipts.length === 0) return 0;
  let count = 0;
  const chunkSize = 400;
  const now = getSyncedNowIso();
  for (let i = 0; i < receipts.length; i += chunkSize) {
    const chunk = receipts.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    for (const rec of chunk) {
      const ref = doc(db, 'receipts', rec.id);
      batch.set(
        ref,
        withServerWriteMeta({ ...rec, updatedAt: rec.updatedAt || now }),
        { merge: true }
      );
      count++;
    }
    await batch.commit();
  }
  return count;
}

export function subscribeToRemoteReceipts(
  onReceiptsChange: (receipts: ReceiptData[]) => void,
  onError?: (err: Error) => void
): () => void {
  const recQuery = query(
    collection(db, 'receipts'),
    orderBy('date', 'desc'),
    limit(300)
  );
  return onSnapshot(
    recQuery,
    (snapshot) => {
      const remoteReceipts: ReceiptData[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        remoteReceipts.push(extractCleanDocData<ReceiptData>(d, isConfirmedServer));
      });
      remoteReceipts.sort(
        (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
      );
      onReceiptsChange(remoteReceipts);
    },
    (error) => {
      console.warn('[Firestore] Realtime receipts listener warning:', error);
      if (onError) onError(error);
    }
  );
}

// --- Purchase Orders Sync ---

export async function savePurchaseOrderToFirestore(po: PurchaseOrder): Promise<void> {
  try {
    const updatedAt = po.updatedAt || getSyncedNowIso();
    const payload = sanitizeForFirestore({
      ...po,
      updatedAt,
    });
    await queueAndSyncOperation({
      opType: 'upsert',
      collection: 'purchase_orders',
      docId: po.id,
      label: `PO #${po.poNumber}`,
      payload,
      updatedAt,
    });
  } catch (err) {
    console.warn('[Firestore] Failed to save purchase order:', err);
  }
}

export async function deletePurchaseOrderFromFirestore(poId: string): Promise<void> {
  try {
    await queueAndSyncOperation({
      opType: 'delete',
      collection: 'purchase_orders',
      docId: poId,
      label: `Delete PO ${poId}`,
      updatedAt: getSyncedNowIso(),
    });
  } catch (err) {
    console.warn('[Firestore] Failed to delete purchase order:', err);
  }
}

export async function uploadAllPurchaseOrdersToFirestore(orders: PurchaseOrder[]): Promise<number> {
  if (!orders || orders.length === 0) return 0;
  let count = 0;
  const chunkSize = 400;
  const now = getSyncedNowIso();
  for (let i = 0; i < orders.length; i += chunkSize) {
    const chunk = orders.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    for (const po of chunk) {
      const ref = doc(db, 'purchase_orders', po.id);
      batch.set(
        ref,
        withServerWriteMeta({ ...po, updatedAt: po.updatedAt || now }),
        { merge: true }
      );
      count++;
    }
    await batch.commit();
  }
  return count;
}

export function subscribeToRemotePurchaseOrders(
  onOrdersChange: (orders: PurchaseOrder[]) => void,
  onError?: (err: Error) => void
): () => void {
  const poQuery = query(
    collection(db, 'purchase_orders'),
    orderBy('orderDate', 'desc'),
    limit(200)
  );
  return onSnapshot(
    poQuery,
    (snapshot) => {
      const remoteOrders: PurchaseOrder[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        remoteOrders.push(extractCleanDocData<PurchaseOrder>(d, isConfirmedServer));
      });
      remoteOrders.sort(
        (a, b) => new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime()
      );
      onOrdersChange(remoteOrders);
    },
    (error) => {
      console.warn('[Firestore] Realtime purchase orders listener warning:', error);
      if (onError) onError(error);
    }
  );
}

// --- Suppliers Directory Sync ---

export async function saveSupplierToFirestore(supplier: Supplier): Promise<void> {
  try {
    const updatedAt = supplier.updatedAt || getSyncedNowIso();
    const payload = sanitizeForFirestore({
      ...supplier,
      updatedAt,
    });
    await queueAndSyncOperation({
      opType: 'upsert',
      collection: 'suppliers',
      docId: supplier.id,
      label: `Supplier: ${supplier.name}`,
      payload,
      updatedAt,
    });
  } catch (err) {
    console.warn('[Firestore] Failed to save supplier:', err);
  }
}

export async function deleteSupplierFromFirestore(supplierId: string): Promise<void> {
  try {
    await queueAndSyncOperation({
      opType: 'delete',
      collection: 'suppliers',
      docId: supplierId,
      label: `Delete supplier ${supplierId}`,
      updatedAt: getSyncedNowIso(),
    });
  } catch (err) {
    console.warn('[Firestore] Failed to delete supplier:', err);
  }
}

export async function uploadAllSuppliersToFirestore(suppliers: Supplier[]): Promise<number> {
  if (!suppliers || suppliers.length === 0) return 0;
  let count = 0;
  const chunkSize = 400;
  const now = getSyncedNowIso();
  for (let i = 0; i < suppliers.length; i += chunkSize) {
    const chunk = suppliers.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    for (const sup of chunk) {
      const ref = doc(db, 'suppliers', sup.id);
      batch.set(
        ref,
        withServerWriteMeta({ ...sup, updatedAt: sup.updatedAt || now }),
        { merge: true }
      );
      count++;
    }
    await batch.commit();
  }
  return count;
}

export function subscribeToRemoteSuppliers(
  onSuppliersChange: (suppliers: Supplier[]) => void,
  onError?: (err: Error) => void
): () => void {
  const supCol = collection(db, 'suppliers');
  return onSnapshot(
    supCol,
    (snapshot) => {
      const remoteSuppliers: Supplier[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        remoteSuppliers.push(extractCleanDocData<Supplier>(d, isConfirmedServer));
      });
      onSuppliersChange(remoteSuppliers);
    },
    (error) => {
      console.warn('[Firestore] Realtime suppliers listener warning:', error);
      if (onError) onError(error);
    }
  );
}

// --- Cloud Store Settings Sync (app_config/store_settings) ---

export async function saveStoreSettingsToFirestore(settings: AppSettings): Promise<void> {
  try {
    const { theme: _localTheme, ...cloudFields } = settings;
    const updatedAt = getSyncedNowIso();
    const payload = sanitizeForFirestore({
      ...cloudFields,
      updatedAt,
    });
    if (typeof payload.customLogoUrl === 'string' && payload.customLogoUrl.length > 900000) {
      delete payload.customLogoUrl;
    }
    await queueAndSyncOperation({
      opType: 'upsert',
      collection: 'app_config',
      docId: 'store_settings',
      label: 'Store Settings',
      payload,
      updatedAt,
    });
  } catch (err) {
    console.warn('[Firestore] Failed to save store settings:', err);
  }
}

export function subscribeToStoreSettings(
  onSettingsChange: (remoteSettings: Partial<AppSettings>) => void,
  onError?: (err: Error) => void
): () => void {
  const settingsRef = doc(db, 'app_config', 'store_settings');
  return onSnapshot(
    settingsRef,
    (snapshot) => {
      if (snapshot.exists()) {
        const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
        const data = stripServerWriteMeta<Partial<AppSettings>>(
          (snapshot.data() || {}) as Record<string, any>,
          isConfirmedServer
        );
        const { theme: _ignoredTheme, ...cloudFields } = data;
        onSettingsChange(cloudFields);
      }
    },
    (error) => {
      console.warn('[Firestore] Realtime store settings listener warning:', error);
      if (onError) onError(error);
    }
  );
}

/**
 * Save a daily expense record to Firestore
 */
export async function saveExpenseToFirestore(expense: DailyExpense): Promise<void> {
  try {
    const updatedAt = getSyncedNowIso();
    const payload = sanitizeForFirestore({
      ...expense,
      updatedAt,
    });
    await queueAndSyncOperation({
      opType: 'upsert',
      collection: 'expenses',
      docId: expense.id,
      label: `Expense: ${expense.description || expense.category}`,
      payload,
      updatedAt,
    });
  } catch (err) {
    console.warn('[Firestore] Failed to save expense:', err);
  }
}

/**
 * Delete a daily expense record from Firestore
 */
export async function deleteExpenseFromFirestore(expenseId: string): Promise<void> {
  try {
    await queueAndSyncOperation({
      opType: 'delete',
      collection: 'expenses',
      docId: expenseId,
      label: `Delete expense ${expenseId}`,
      updatedAt: getSyncedNowIso(),
    });
  } catch (err) {
    console.warn('[Firestore] Failed to delete expense:', err);
  }
}

/**
 * Subscribe to real-time daily expenses in Firestore
 */
export function subscribeToRemoteExpenses(
  onExpensesChange: (expenses: DailyExpense[]) => void,
  onError?: (err: Error) => void
): () => void {
  const expQuery = query(
    collection(db, 'expenses'),
    orderBy('date', 'desc'),
    limit(300)
  );
  return onSnapshot(
    expQuery,
    (snapshot) => {
      const remoteExpenses: DailyExpense[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        remoteExpenses.push(extractCleanDocData<DailyExpense>(d, isConfirmedServer));
      });
      onExpensesChange(remoteExpenses);
    },
    (error) => {
      console.warn('[Firestore] Realtime expenses listener warning:', error);
      if (onError) onError(error);
    }
  );
}

/**
 * Save a daily bank deposit to Firestore
 */
export async function saveDepositToFirestore(deposit: BankDeposit): Promise<void> {
  try {
    const updatedAt = getSyncedNowIso();
    const payload = sanitizeForFirestore({
      ...deposit,
      updatedAt,
    });
    await queueAndSyncOperation({
      opType: 'upsert',
      collection: 'bank_deposits',
      docId: deposit.id,
      label: `Bank Deposit: ${deposit.bankName}`,
      payload,
      updatedAt,
    });
  } catch (err) {
    console.warn('[Firestore] Failed to save bank deposit:', err);
  }
}

/**
 * Delete a bank deposit record from Firestore
 */
export async function deleteDepositFromFirestore(depositId: string): Promise<void> {
  try {
    await queueAndSyncOperation({
      opType: 'delete',
      collection: 'bank_deposits',
      docId: depositId,
      label: `Delete bank deposit ${depositId}`,
      updatedAt: getSyncedNowIso(),
    });
  } catch (err) {
    console.warn('[Firestore] Failed to delete bank deposit:', err);
  }
}

/**
 * Subscribe to real-time bank deposits in Firestore
 */
export function subscribeToRemoteDeposits(
  onDepositsChange: (deposits: BankDeposit[]) => void,
  onError?: (err: Error) => void
): () => void {
  const depQuery = query(
    collection(db, 'bank_deposits'),
    orderBy('date', 'desc'),
    limit(300)
  );
  return onSnapshot(
    depQuery,
    (snapshot) => {
      const remoteDeposits: BankDeposit[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        remoteDeposits.push(extractCleanDocData<BankDeposit>(d, isConfirmedServer));
      });
      onDepositsChange(remoteDeposits);
    },
    (error) => {
      console.warn('[Firestore] Realtime bank deposits listener warning:', error);
      if (onError) onError(error);
    }
  );
}

/**
 * Save a credit customer debt repayment to Firestore
 */
export async function saveCreditPaymentToFirestore(payment: CreditCustomerPayment): Promise<void> {
  try {
    const updatedAt = getSyncedNowIso();
    const payload = sanitizeForFirestore({
      ...payment,
      updatedAt,
    });
    await queueAndSyncOperation({
      opType: 'upsert',
      collection: 'credit_payments',
      docId: payment.id,
      label: `Credit Payment: ${payment.customerName}`,
      payload,
      updatedAt,
    });
  } catch (err) {
    console.warn('[Firestore] Failed to save credit customer payment:', err);
  }
}

/**
 * Delete a credit customer debt repayment record from Firestore
 */
export async function deleteCreditPaymentFromFirestore(paymentId: string): Promise<void> {
  try {
    await queueAndSyncOperation({
      opType: 'delete',
      collection: 'credit_payments',
      docId: paymentId,
      label: `Delete credit payment ${paymentId}`,
      updatedAt: getSyncedNowIso(),
    });
  } catch (err) {
    console.warn('[Firestore] Failed to delete credit customer payment:', err);
  }
}

/**
 * Subscribe to real-time credit customer payments in Firestore
 */
export function subscribeToRemoteCreditPayments(
  onPaymentsChange: (payments: CreditCustomerPayment[]) => void,
  onError?: (err: Error) => void
): () => void {
  const payQuery = query(
    collection(db, 'credit_payments'),
    orderBy('date', 'desc'),
    limit(300)
  );
  return onSnapshot(
    payQuery,
    (snapshot) => {
      const remotePayments: CreditCustomerPayment[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        remotePayments.push(extractCleanDocData<CreditCustomerPayment>(d, isConfirmedServer));
      });
      onPaymentsChange(remotePayments);
    },
    (error) => {
      console.warn('[Firestore] Realtime credit payments listener warning:', error);
      if (onError) onError(error);
    }
  );
}

/**
 * Save a crate return (empty bottles/crates batch) to Firestore
 */
export async function saveCrateReturnToFirestore(crateReturn: CrateReturn): Promise<void> {
  try {
    const updatedAt = getSyncedNowIso();
    const payload = sanitizeForFirestore({
      ...crateReturn,
      updatedAt,
    });
    await queueAndSyncOperation({
      opType: 'upsert',
      collection: 'crate_returns',
      docId: crateReturn.id,
      label: `Crate Return: ${crateReturn.brand}`,
      payload,
      updatedAt,
    });
  } catch (err) {
    console.warn('[Firestore] Failed to save crate return:', err);
  }
}

/**
 * Delete a crate return record from Firestore
 */
export async function deleteCrateReturnFromFirestore(returnId: string): Promise<void> {
  try {
    await queueAndSyncOperation({
      opType: 'delete',
      collection: 'crate_returns',
      docId: returnId,
      label: `Delete crate return ${returnId}`,
      updatedAt: getSyncedNowIso(),
    });
  } catch (err) {
    console.warn('[Firestore] Failed to delete crate return:', err);
  }
}

/**
 * Subscribe to real-time crate returns in Firestore
 */
export function subscribeToRemoteCrateReturns(
  onReturnsChange: (returns: CrateReturn[]) => void,
  onError?: (err: Error) => void
): () => void {
  const crateQuery = query(
    collection(db, 'crate_returns'),
    orderBy('date', 'desc'),
    limit(300)
  );
  return onSnapshot(
    crateQuery,
    (snapshot) => {
      const remoteReturns: CrateReturn[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        remoteReturns.push(extractCleanDocData<CrateReturn>(d, isConfirmedServer));
      });
      onReturnsChange(remoteReturns);
    },
    (error) => {
      console.warn('[Firestore] Realtime crate returns listener warning:', error);
      if (onError) onError(error);
    }
  );
}

/**
 * Save a sales rep dispatch record to Firestore
 */
export async function saveDispatchToFirestore(dispatch: SalesRepDispatch): Promise<void> {
  try {
    const updatedAt = getSyncedNowIso();
    const payload = sanitizeForFirestore({
      ...dispatch,
      updatedAt,
    });
    await queueAndSyncOperation({
      opType: 'upsert',
      collection: 'sales_rep_dispatches',
      docId: dispatch.id,
      label: `Dispatch #${dispatch.dispatchNumber}`,
      payload,
      updatedAt,
    });
  } catch (err) {
    console.warn('[Firestore] Failed to save sales rep dispatch:', err);
  }
}

/**
 * Delete a sales rep dispatch record from Firestore
 */
export async function deleteDispatchFromFirestore(dispatchId: string): Promise<void> {
  try {
    await queueAndSyncOperation({
      opType: 'delete',
      collection: 'sales_rep_dispatches',
      docId: dispatchId,
      label: `Delete dispatch ${dispatchId}`,
      updatedAt: getSyncedNowIso(),
    });
  } catch (err) {
    console.warn('[Firestore] Failed to delete sales rep dispatch:', err);
  }
}

/**
 * Subscribe to real-time sales rep dispatches in Firestore
 */
export function subscribeToRemoteDispatches(
  onDispatchesChange: (dispatches: SalesRepDispatch[]) => void,
  onError?: (err: Error) => void
): () => void {
  const dispQuery = query(
    collection(db, 'sales_rep_dispatches'),
    orderBy('createdAt', 'desc'),
    limit(200)
  );
  return onSnapshot(
    dispQuery,
    (snapshot) => {
      const remoteDispatches: SalesRepDispatch[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        remoteDispatches.push(extractCleanDocData<SalesRepDispatch>(d, isConfirmedServer));
      });
      onDispatchesChange(remoteDispatches);
    },
    (error) => {
      console.warn('[Firestore] Realtime sales rep dispatches listener warning:', error);
      if (onError) onError(error);
    }
  );
}

/**
 * Save or update a staff user to Firestore
 */
export async function saveUserToFirestore(user: AppUser): Promise<void> {
  try {
    const payload = sanitizeForFirestore(user);
    await queueAndSyncOperation({
      opType: 'upsert',
      collection: 'users',
      docId: user.id,
      label: `User: ${user.name}`,
      payload,
      updatedAt: getSyncedNowIso(),
    });
  } catch (err) {
    console.warn('[Firestore] Failed to save user:', err);
  }
}

/**
 * Delete a staff user from Firestore
 */
export async function deleteUserFromFirestore(userId: string): Promise<void> {
  try {
    await queueAndSyncOperation({
      opType: 'delete',
      collection: 'users',
      docId: userId,
      label: `Delete user ${userId}`,
      updatedAt: getSyncedNowIso(),
    });
  } catch (err) {
    console.warn('[Firestore] Failed to delete user:', err);
  }
}

/**
 * Upload all current local users to Firestore in batches
 */
export async function uploadAllUsersToFirestore(users: AppUser[]): Promise<number> {
  if (!users || users.length === 0) return 0;
  let count = 0;
  const batch = writeBatch(db);
  for (const user of users) {
    const ref = doc(db, 'users', user.id);
    batch.set(ref, withServerWriteMeta(user), { merge: true });
    count++;
  }
  await batch.commit();
  return count;
}

/**
 * Fetch all staff users once from Firestore (used for new-device boot hydration)
 */
export async function fetchRemoteUsers(): Promise<AppUser[]> {
  const snap = await getDocs(collection(db, 'users'));
  const remoteUsers: AppUser[] = [];
  const isConfirmedServer = !snap.metadata.fromCache;
  snap.forEach((d) => {
    remoteUsers.push(extractCleanDocData<AppUser>(d, isConfirmedServer));
  });
  return remoteUsers;
}

/**
 * Subscribe to real-time users list in Firestore
 */
export function subscribeToRemoteUsers(
  onUsersChange: (users: AppUser[]) => void,
  onError?: (err: Error) => void
): () => void {
  const usersCol = collection(db, 'users');
  return onSnapshot(
    usersCol,
    (snapshot) => {
      const remoteUsers: AppUser[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        remoteUsers.push(extractCleanDocData<AppUser>(d, isConfirmedServer));
      });
      if (remoteUsers.length > 0) {
        onUsersChange(remoteUsers);
      }
    },
    (error) => {
      console.warn('[Firestore] Realtime users listener warning:', error);
      if (onError) onError(error);
    }
  );
}

/**
 * Broadcast / heartbeat active supervisor or admin presence
 */
export async function saveSupervisorPresenceToFirestore(presence: SupervisorPresence): Promise<void> {
  try {
    const presRef = doc(db, 'supervisor_presences', presence.id);
    await setDoc(presRef, withServerWriteMeta(presence), { merge: true });
  } catch (err) {
    console.warn('[Firestore] Failed to update supervisor presence:', err);
  }
}

/**
 * Remove supervisor presence on sign out or tab close
 */
export async function deleteSupervisorPresenceFromFirestore(presenceId: string): Promise<void> {
  try {
    const presRef = doc(db, 'supervisor_presences', presenceId);
    await deleteDoc(presRef);
  } catch (err) {
    console.warn('[Firestore] Failed to delete supervisor presence:', err);
  }
}

/**
 * Subscribe to real-time active supervisor and admin presences
 */
export function subscribeToSupervisorPresences(
  onPresencesChange: (presences: SupervisorPresence[]) => void,
  onError?: (err: Error) => void
): () => void {
  const presCol = collection(db, 'supervisor_presences');
  return onSnapshot(
    presCol,
    (snapshot) => {
      const remotePresences: SupervisorPresence[] = [];
      const now = getSyncedNowMs();
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        const clean = extractCleanDocData<SupervisorPresence>(d, isConfirmedServer);
        // Keep presences seen within the last 5 minutes as online
        const lastSeenMs = new Date(clean.lastSeen).getTime();
        if (now - lastSeenMs < 5 * 60 * 1000) {
          remotePresences.push(clean);
        }
      });
      onPresencesChange(remotePresences);
    },
    (error) => {
      console.warn('[Firestore] Realtime supervisor presences listener warning:', error);
      if (onError) onError(error);
    }
  );
}

/**
 * Log a real-time activity event for supervisors to monitor
 */
export async function logActivityEventToFirestore(event: ActivityEvent): Promise<void> {
  try {
    const eventRef = doc(db, 'activity_events', event.id);
    await setDoc(eventRef, withServerWriteMeta(event), { merge: true });
  } catch (err) {
    console.warn('[Firestore] Failed to log activity event:', err);
  }
}

/**
 * Subscribe to real-time activity events for live supervisor monitoring
 */
export function subscribeToActivityEvents(
  onEventsChange: (events: ActivityEvent[]) => void,
  onError?: (err: Error) => void
): () => void {
  const eventsQuery = query(
    collection(db, 'activity_events'),
    orderBy('timestamp', 'desc'),
    limit(100)
  );
  return onSnapshot(
    eventsQuery,
    (snapshot) => {
      const remoteEvents: ActivityEvent[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        remoteEvents.push(extractCleanDocData<ActivityEvent>(d, isConfirmedServer));
      });
      // Sort newest first
      remoteEvents.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      onEventsChange(remoteEvents.slice(0, 100)); // Cap at 100 newest items
    },
    (error) => {
      console.warn('[Firestore] Realtime activity events listener warning:', error);
      if (onError) onError(error);
    }
  );
}

// --- Cloud-Stored Dev Password Management (app_config/dev_security) ---

export const INITIAL_DEV_PASSWORD = 'PaerMtil5090';

export interface DevSecurityConfig {
  id: string;
  passwordHash: string;
  updatedAt: string;
  updatedBy?: string;
}

/**
 * Pure-JS + WebCrypto SHA-256 hex digest of a plaintext password
 */
export async function computeSha256Hex(text: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const encoder = new TextEncoder();
    const data = encoder.encode(text);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Fallback deterministic hex encoding if crypto.subtle is unavailable
  return Array.from(text)
    .map((c) => c.charCodeAt(0).toString(16).padStart(2, '0'))
    .join('')
    .padEnd(64, '0')
    .slice(0, 64);
}

/**
 * Ensures app_config/dev_security exists in Cloud Firestore.
 * If missing or still using a legacy seed, seeds it with the exact SHA-256 hash of "PaerMtil5090".
 */
export async function ensureCloudDevPasswordInitialized(): Promise<DevSecurityConfig> {
  const defaultHash = await computeSha256Hex(INITIAL_DEV_PASSWORD);
  const configRef = doc(db, 'app_config', 'dev_security');
  try {
    const snap = await getDoc(configRef);
    if (snap.exists()) {
      const data = extractCleanDocData<DevSecurityConfig>(snap, !snap.metadata.fromCache);
      // If it was seeded with an old placeholder by system initialization, refresh it with exact hash
      if (data && data.passwordHash && data.updatedBy !== 'System Initialization') {
        try {
          localStorage.setItem('win_inv_dev_security_cache', JSON.stringify(data));
        } catch {}
        return data;
      }
    }

    const initialConfig: DevSecurityConfig = {
      id: 'dev_security',
      passwordHash: defaultHash,
      updatedAt: getSyncedNowIso(),
      updatedBy: 'Initial Seed',
    };
    await setDoc(configRef, withServerWriteMeta(initialConfig), { merge: true });
    try {
      localStorage.setItem('win_inv_dev_security_cache', JSON.stringify(initialConfig));
    } catch {}
    return initialConfig;
  } catch (err) {
    console.warn('[Firestore] Falling back to cached/default Dev security config:', err);
    try {
      const cached = localStorage.getItem('win_inv_dev_security_cache');
      if (cached) {
        const parsed = JSON.parse(cached) as DevSecurityConfig;
        if (parsed && parsed.updatedBy !== 'System Initialization') {
          return parsed;
        }
      }
    } catch {}
    return {
      id: 'dev_security',
      passwordHash: defaultHash,
      updatedAt: getSyncedNowIso(),
      updatedBy: 'Default Fallback',
    };
  }
}

/**
 * Verifies a candidate password against the live Firestore app_config/dev_security document
 */
export async function verifyCloudDevPassword(candidatePassword: string): Promise<{
  valid: boolean;
  config: DevSecurityConfig;
}> {
  const cleanCandidate = candidatePassword.trim();
  const candidateHash = await computeSha256Hex(cleanCandidate);
  const defaultHash = await computeSha256Hex(INITIAL_DEV_PASSWORD);
  const configRef = doc(db, 'app_config', 'dev_security');

  try {
    let snap;
    try {
      snap = await getDocFromServer(configRef);
    } catch {
      snap = await getDoc(configRef);
    }

    if (snap && snap.exists()) {
      const config = extractCleanDocData<DevSecurityConfig>(snap, !snap.metadata.fromCache);
      // If document was never manually changed by user, ensure initial password works and repair hash
      if (config && config.updatedBy === 'System Initialization') {
        const fixedConfig: DevSecurityConfig = {
          id: 'dev_security',
          passwordHash: defaultHash,
          updatedAt: getSyncedNowIso(),
          updatedBy: 'Initial Seed',
        };
        await setDoc(configRef, withServerWriteMeta(fixedConfig), { merge: true });
        try {
          localStorage.setItem('win_inv_dev_security_cache', JSON.stringify(fixedConfig));
        } catch {}
        return {
          valid: candidateHash === defaultHash,
          config: fixedConfig,
        };
      }

      if (config && config.passwordHash) {
        try {
          localStorage.setItem('win_inv_dev_security_cache', JSON.stringify(config));
        } catch {}
        return {
          valid: candidateHash === config.passwordHash,
          config,
        };
      }
    }

    // Seed initial document if not yet present in cloud
    const seeded = await ensureCloudDevPasswordInitialized();
    return {
      valid: candidateHash === seeded.passwordHash,
      config: seeded,
    };
  } catch (err) {
    console.warn('[Firestore] Cloud password check offline fallback:', err);
    const fallbackConfig = await ensureCloudDevPasswordInitialized();
    return {
      valid: candidateHash === fallbackConfig.passwordHash || cleanCandidate === INITIAL_DEV_PASSWORD,
      config: fallbackConfig,
    };
  }
}

/**
 * Updates the Dev password in Cloud Firestore after verifying the current password
 */
export async function updateCloudDevPassword(
  currentPassword: string,
  newPassword: string,
  operatorName: string = 'Administrator'
): Promise<{ success: boolean; message: string; config?: DevSecurityConfig }> {
  const check = await verifyCloudDevPassword(currentPassword);
  if (!check.valid) {
    return {
      success: false,
      message: 'Current Dev password is incorrect.',
    };
  }

  const trimmedNew = newPassword.trim();
  if (trimmedNew.length < 4) {
    return {
      success: false,
      message: 'New Dev password must be at least 4 characters.',
    };
  }

  const newHash = await computeSha256Hex(trimmedNew);
  const updatedConfig: DevSecurityConfig = {
    id: 'dev_security',
    passwordHash: newHash,
    updatedAt: getSyncedNowIso(),
    updatedBy: operatorName,
  };

  try {
    const configRef = doc(db, 'app_config', 'dev_security');
    await setDoc(configRef, withServerWriteMeta(updatedConfig), { merge: true });
    try {
      localStorage.setItem('win_inv_dev_security_cache', JSON.stringify(updatedConfig));
    } catch {}
    return {
      success: true,
      message: 'Cloud Dev password updated and synchronized across all devices.',
      config: updatedConfig,
    };
  } catch (err: any) {
    console.error('[Firestore] Failed to update Cloud Dev password:', err);
    return {
      success: false,
      message: err?.message || 'Failed to update password in Cloud Firestore.',
    };
  }
}

// --- Active Device Session & Login Tracking (Firestore active_devices) ---

export const APP_BUILD_VERSION = '1.2.12';

/**
 * Generates or retrieves a persistent unique ID for this device/browser instance
 */
export function getOrCreateLocalDeviceId(): string {
  try {
    const existing = localStorage.getItem('win_inv_device_id');
    if (existing && /^[a-zA-Z0-9_\-]+$/.test(existing)) {
      return existing;
    }
    const randomPart = Array.from({ length: 6 }, () =>
      Math.floor(Math.random() * 16)
        .toString(16)
        .toUpperCase()
    ).join('');
    const newId = `DEV-${randomPart}`;
    localStorage.setItem('win_inv_device_id', newId);
    return newId;
  } catch {
    return 'DEV-LOCAL01';
  }
}

export const MASTER_DEVICE_ID = 'DEV-0B4CAC';

export function isMasterDevice(): boolean {
  return getOrCreateLocalDeviceId() === MASTER_DEVICE_ID;
}

/**
 * Detects whether this instance is running in Windows Electron, Android/Mobile, or Web Browser
 */
export function detectDevicePlatformAndOS(): {
  platform: string;
  osInfo: string;
  defaultDeviceName: string;
} {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      platform: 'Desktop Workstation',
      osInfo: 'Windows / Node',
      defaultDeviceName: 'Main Desktop Station',
    };
  }

  const ua = navigator.userAgent || '';
  const isElectron = ua.toLowerCase().includes('electron') || Boolean((window as any).electronAPI);
  const isAndroid = /android/i.test(ua) || window.location.search.includes('mode=android');
  const isIOS = /iphone|ipad|ipod/i.test(ua);

  let os = 'Windows PC';
  if (/windows nt 10/i.test(ua)) os = 'Windows 10/11';
  else if (/macintosh|mac os x/i.test(ua)) os = 'macOS';
  else if (/android/i.test(ua)) os = 'Android OS';
  else if (isIOS) os = 'iOS';
  else if (/linux/i.test(ua)) os = 'Linux';

  let browser = 'Browser';
  if (isElectron) browser = 'Electron Native';
  else if (/edg\//i.test(ua)) browser = 'Microsoft Edge';
  else if (/chrome\//i.test(ua)) browser = 'Google Chrome';
  else if (/firefox\//i.test(ua)) browser = 'Mozilla Firefox';
  else if (/safari\//i.test(ua)) browser = 'Safari';

  const platform = isElectron
    ? 'Windows Electron'
    : isAndroid || isIOS
    ? 'Mobile / Android'
    : 'Web Browser';

  const shortId = getOrCreateLocalDeviceId().replace('DEV-', '');
  const defaultDeviceName = isElectron
    ? `Windows POS #${shortId.slice(0, 4)}`
    : isAndroid || isIOS
    ? `Mobile Handheld #${shortId.slice(0, 4)}`
    : `${os} Workstation #${shortId.slice(0, 4)}`;

  return {
    platform,
    osInfo: `${os} • ${browser}`,
    defaultDeviceName,
  };
}

export function getLocalDeviceName(): string {
  const { defaultDeviceName } = detectDevicePlatformAndOS();
  try {
    const saved = localStorage.getItem('win_inv_device_name');
    return saved && saved.trim() ? saved.trim() : defaultDeviceName;
  } catch {
    return defaultDeviceName;
  }
}

export function setLocalDeviceName(name: string): string {
  const clean = name.trim().slice(0, 80) || detectDevicePlatformAndOS().defaultDeviceName;
  try {
    localStorage.setItem('win_inv_device_name', clean);
  } catch {}
  return clean;
}

const HEARTBEAT_THROTTLE_MS = 3 * 60 * 1000; // Minimum 3 min between non-forced 'online' heartbeats
let lastDeviceHeartbeatMeta: {
  userId: string;
  status: 'online' | 'offline';
  deviceName: string;
  timestampMs: number;
} | null = null;

/**
 * Registers or heartbeats the current device's login status in Firestore (`active_devices/{deviceId}`)
 */
export async function upsertActiveDeviceSession(
  user: AppUser | null,
  status: 'online' | 'offline',
  customDeviceName?: string,
  force = false
): Promise<ActiveDeviceSession | null> {
  const deviceId = getOrCreateLocalDeviceId();
  const { platform, osInfo } = detectDevicePlatformAndOS();
  const deviceName = customDeviceName ? setLocalDeviceName(customDeviceName) : getLocalDeviceName();
  const effectiveStatus: 'online' | 'offline' = user ? status : 'offline';
  const effectiveUserId = user?.id || 'signed_out';
  const rawNowMs = Date.now();

  if (
    !force &&
    !customDeviceName &&
    effectiveStatus === 'online' &&
    lastDeviceHeartbeatMeta &&
    lastDeviceHeartbeatMeta.userId === effectiveUserId &&
    lastDeviceHeartbeatMeta.status === effectiveStatus &&
    lastDeviceHeartbeatMeta.deviceName === deviceName &&
    rawNowMs - lastDeviceHeartbeatMeta.timestampMs < HEARTBEAT_THROTTLE_MS
  ) {
    return null;
  }

  const now = getSyncedNowIso();

  let loginTime = now;
  try {
    const savedLogin = sessionStorage.getItem('win_inv_device_login_time');
    if (savedLogin && effectiveStatus === 'online') {
      loginTime = savedLogin;
    } else if (effectiveStatus === 'online') {
      sessionStorage.setItem('win_inv_device_login_time', now);
    }
  } catch {}

  const isMaster = deviceId === MASTER_DEVICE_ID;
  const sessionPayload: ActiveDeviceSession = {
    id: deviceId,
    deviceName,
    platform,
    osInfo,
    userId: effectiveUserId,
    userName: user?.name || 'Signed Out (Lock Screen)',
    userRole: user?.role || 'sales_manager',
    userEmail: user?.email || '',
    location: user?.location || 'Main Warehouse / POS',
    appVersion: APP_BUILD_VERSION,
    status: effectiveStatus,
    loginTime,
    lastActive: now,
    isMaster,
    syncRole: isMaster ? 'master' : 'replica',
  };

  try {
    const ref = doc(db, 'active_devices', deviceId);
    await setDoc(ref, withServerWriteMeta(sessionPayload), { merge: true });
    lastDeviceHeartbeatMeta = {
      userId: effectiveUserId,
      status: effectiveStatus,
      deviceName,
      timestampMs: rawNowMs,
    };
    return sessionPayload;
  } catch (err) {
    console.warn('[Firestore] Failed to heartbeat active device session:', err);
    return null;
  }
}

/**
 * Remotely forces a logged-in device to sign out (sets status = 'revoked')
 */
export async function revokeDeviceSessionInFirestore(deviceSession: ActiveDeviceSession): Promise<void> {
  try {
    const ref = doc(db, 'active_devices', deviceSession.id);
    const updated: ActiveDeviceSession = {
      ...deviceSession,
      status: 'revoked',
      lastActive: getSyncedNowIso(),
    };
    await setDoc(ref, withServerWriteMeta(updated), { merge: true });
  } catch (err) {
    console.warn('[Firestore] Failed to revoke device session:', err);
  }
}

/**
 * Renames a tracked device in Firestore
 */
export async function renameDeviceSessionInFirestore(
  deviceSession: ActiveDeviceSession,
  newName: string
): Promise<void> {
  const cleanName = newName.trim().slice(0, 80);
  if (!cleanName) return;
  if (deviceSession.id === getOrCreateLocalDeviceId()) {
    setLocalDeviceName(cleanName);
  }
  try {
    const ref = doc(db, 'active_devices', deviceSession.id);
    const updated: ActiveDeviceSession = {
      ...deviceSession,
      deviceName: cleanName,
      lastActive: getSyncedNowIso(),
    };
    await setDoc(ref, withServerWriteMeta(updated), { merge: true });
  } catch (err) {
    console.warn('[Firestore] Failed to rename device session:', err);
  }
}

/**
 * Deletes a device record from Firestore (`active_devices/{deviceId}`)
 */
export async function deleteDeviceSessionFromFirestore(deviceId: string): Promise<void> {
  try {
    const ref = doc(db, 'active_devices', deviceId);
    await deleteDoc(ref);
  } catch (err) {
    console.warn('[Firestore] Failed to delete device session:', err);
  }
}

/**
 * Subscribes in real time to all registered devices in `active_devices`
 */
export function subscribeToActiveDevices(
  onDevicesChange: (devices: ActiveDeviceSession[]) => void,
  onError?: (err: Error) => void
): () => void {
  const colRef = collection(db, 'active_devices');
  return onSnapshot(
    colRef,
    (snapshot) => {
      const devices: ActiveDeviceSession[] = [];
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      snapshot.forEach((d) => {
        devices.push(extractCleanDocData<ActiveDeviceSession>(d, isConfirmedServer));
      });
      // Sort online devices first, then by most recent lastActive
      devices.sort((a, b) => {
        const timeA = new Date(a.lastActive).getTime() || 0;
        const timeB = new Date(b.lastActive).getTime() || 0;
        return timeB - timeA;
      });
      onDevicesChange(devices);
    },
    (error) => {
      console.warn('[Firestore] Realtime active_devices listener warning:', error);
      if (onError) onError(error);
    }
  );
}

/**
 * Subscribes only to this single workstation's document (`active_devices/{deviceId}`)
 * for remote session revocation without reading other devices' heartbeats.
 */
export function subscribeToLocalDeviceSession(
  deviceId: string,
  onSessionChange: (session: ActiveDeviceSession | null) => void,
  onError?: (err: Error) => void
): () => void {
  const docRef = doc(db, 'active_devices', deviceId);
  return onSnapshot(
    docRef,
    (snapshot) => {
      if (!snapshot.exists()) {
        onSessionChange(null);
        return;
      }
      const isConfirmedServer = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      onSessionChange(extractCleanDocData<ActiveDeviceSession>(snapshot, isConfirmedServer));
    },
    (error) => {
      console.warn('[Firestore] Local device session listener warning:', error);
      if (onError) onError(error);
    }
  );
}







