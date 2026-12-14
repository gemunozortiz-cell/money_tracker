/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Three-way merge between this device and the cloud, item by item (by ID).
 *
 *  - base  : the last cloud version this device agreed with
 *  - local : what this device has now
 *  - cloud : what the cloud has now
 *
 * For every item (and every other field of the portfolio):
 *  - changed only on this device  → this device's version is kept
 *    (additions, edits and deletions alike)
 *  - changed only in the cloud    → the cloud's version is taken
 *  - changed on both, differently → CONFLICT: the cloud wins, and it's counted
 *    in `droppedLocalEdits` so the user can be told
 */

import type { PortfolioState } from "./portfolioState";

type ListKey =
  | "instruments"
  | "btcPurchases"
  | "customAssets"
  | "customAssetPurchases"
  | "creditCards"
  | "cardExpenses"
  | "transactions";

// Where the app inserts new items in each list (keeps the UI order natural).
const PREPEND: ListKey[] = ["transactions", "btcPurchases", "cardExpenses", "customAssetPurchases"];
const APPEND: ListKey[] = ["instruments", "creditCards", "customAssets"];
export const LIST_KEYS: ListKey[] = [...PREPEND, ...APPEND];

/** Device-only fields that are never merged from the cloud. */
const DEVICE_KEYS = new Set(["currentDateOffsetDays"]);

type WithId = { id: string };

export interface MergeResult {
  state: PortfolioState;
  /** Items added on this device and kept. */
  keptLocalAdditions: number;
  /** Edits/deletions made on this device (to things the cloud didn't touch) that were kept. */
  keptLocalEdits: number;
  /** Conflicts: changed on both sides; the cloud's version won. */
  droppedLocalEdits: number;
}

const json = (x: unknown) => JSON.stringify(x);
const byId = (list: WithId[] | undefined) => new Map((list || []).map(x => [x.id, x]));

export function mergeWithCloud(base: PortfolioState, local: PortfolioState, cloud: PortfolioState): MergeResult {
  const merged: any = { ...cloud };
  let keptLocalAdditions = 0;
  let keptLocalEdits = 0;
  let droppedLocalEdits = 0;

  for (const key of LIST_KEYS) {
    const baseMap = byId((base as any)[key]);
    const localMap = byId((local as any)[key]);
    const cloudList = (((cloud as any)[key] as WithId[] | undefined) || []);
    const cloudIds = new Set(cloudList.map(x => x.id));
    const out: WithId[] = [];

    // Items the cloud has (in the cloud's order).
    for (const c of cloudList) {
      const b = baseMap.get(c.id);
      const l = localMap.get(c.id);
      const localChanged = json(l) !== json(b);
      const cloudChanged = json(c) !== json(b);
      if (!localChanged || json(l) === json(c)) {
        out.push(c); // untouched here, or both ended the same
      } else if (!cloudChanged) {
        if (l) out.push(l); // edited here only → keep the edit
        keptLocalEdits++; //  (or deleted here only → stays deleted)
      } else {
        out.push(c); // changed on both sides → cloud wins
        droppedLocalEdits++;
      }
    }

    // Items this device has that the cloud doesn't.
    const added: WithId[] = [];
    for (const [id, l] of localMap) {
      if (cloudIds.has(id)) continue;
      const b = baseMap.get(id);
      if (!b) {
        added.push(l); // new on this device
        keptLocalAdditions++;
      } else if (json(l) !== json(b)) {
        droppedLocalEdits++; // edited here, deleted in the cloud → stays deleted
      }
      // else: deleted in the cloud, untouched here → stays deleted
    }

    merged[key] = added.length === 0 ? out : PREPEND.includes(key) ? [...added, ...out] : [...out, ...added];
  }

  // Every other field (userProfile, …): same rule, as a whole value.
  const otherKeys = new Set([...Object.keys(base || {}), ...Object.keys(local || {}), ...Object.keys(cloud || {})]);
  for (const key of otherKeys) {
    if ((LIST_KEYS as string[]).includes(key) || DEVICE_KEYS.has(key)) continue;
    const b = (base as any)[key];
    const l = (local as any)[key];
    const c = (cloud as any)[key];
    if (json(l) === json(b) || json(l) === json(c)) continue; // keep cloud's
    if (json(c) === json(b)) {
      if (l === undefined) delete merged[key];
      else merged[key] = l;
      keptLocalEdits++;
    } else {
      droppedLocalEdits++;
    }
  }

  return { state: merged as PortfolioState, keptLocalAdditions, keptLocalEdits, droppedLocalEdits };
}
