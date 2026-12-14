/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Three-way merge used when this device has local changes the cloud hasn't seen
 * (e.g. things captured while Supabase was unreachable).
 *
 *  - base  : what this device had when it last agreed with the cloud
 *            (the device cache at the moment the cloud read started)
 *  - local : what this device has now
 *  - cloud : what the cloud has now
 *
 * Rule: the cloud wins, EXCEPT items that were ADDED on this device (present in
 * `local`, absent from both `base` and `cloud`): those are kept, so nothing
 * captured offline is lost. Local edits/deletions of existing items are not
 * replayed (cloud wins); `droppedLocalEdits` reports how many were discarded.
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

type WithId = { id: string };

export interface MergeResult {
  state: PortfolioState;
  /** Items added on this device and kept in the merged state. */
  keptLocalAdditions: number;
  /** Local edits/deletions of pre-existing items that were discarded (cloud won). */
  droppedLocalEdits: number;
}

const ids = (list: WithId[] | undefined) => new Set((list || []).map(x => x.id));
const byId = (list: WithId[] | undefined) => new Map((list || []).map(x => [x.id, x]));

export function mergeLocalAdditions(base: PortfolioState, local: PortfolioState, cloud: PortfolioState): MergeResult {
  const merged: any = { ...cloud };
  let keptLocalAdditions = 0;
  let droppedLocalEdits = 0;

  for (const key of LIST_KEYS) {
    const baseList = (base as any)[key] as WithId[] | undefined;
    const localList = (local as any)[key] as WithId[] | undefined;
    const cloudList = ((cloud as any)[key] as WithId[] | undefined) || [];
    const baseIds = ids(baseList);
    const cloudIds = ids(cloudList);

    const added = (localList || []).filter(x => !baseIds.has(x.id) && !cloudIds.has(x.id));
    keptLocalAdditions += added.length;
    merged[key] = added.length === 0 ? cloudList : PREPEND.includes(key) ? [...added, ...cloudList] : [...cloudList, ...added];

    // Count local edits/deletions of items that already existed and that the
    // cloud does NOT already reflect (those are discarded: the cloud wins).
    const baseMap = byId(baseList);
    const localMap = byId(localList);
    const cloudMap = byId(cloudList);
    for (const [id, baseItem] of baseMap) {
      const localJson = JSON.stringify(localMap.get(id));
      if (localJson === JSON.stringify(baseItem)) continue; // not touched here
      if (localJson !== JSON.stringify(cloudMap.get(id))) droppedLocalEdits++;
    }
  }

  // Onboarding answers: if only this device has them, keep them.
  if (!cloud.userProfile && local.userProfile) merged.userProfile = local.userProfile;

  return { state: merged as PortfolioState, keptLocalAdditions, droppedLocalEdits };
}
