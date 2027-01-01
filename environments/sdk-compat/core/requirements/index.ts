// A read that names its chain (`chain.individuality...`) belongs to that chain. One that
// does not (`api.tx.Coinage.transfer`) belongs to every chain whose descriptor has the
// pallet: `Coinage` only exists on People, while `System` lands on every chain.
//
// A call that is given calls, as `api.tx.Sudo.sudo({ call })`, runs where they run. So
// without a chain of its own it goes where the calls it wraps go, when the scanner followed
// them all (see inputs/runtime-access/trace/index.ts). Otherwise it goes by its pallet, like any other.

import type SdkDescriptor from "../../inputs/descriptor/index.ts";
import { CHAIN_KEYS, DIRECTION, parseSelector } from "../../model/selector.ts";
import type { ChainKey, Selector } from "../../model/types.ts";
import type RuntimeAccesses from "../../inputs/runtime-access/index.ts";
import type { RuntimeAccess } from "../../inputs/runtime-access/types.ts";
import type { Requirement, RequirementSet } from "./types.ts";

type PlacedBy = Requirement["placedBy"];

/** The accesses placed on one chain, per selector, and how each got there. */
type Placed = Map<Selector, { accesses: RuntimeAccess[]; by: Set<PlacedBy> }>;

/**
 * `descriptors` maps each chain-client key to the descriptor for the network being
 * checked, e.g. `{ individuality: paseo-individuality, assetHub: paseo-asset-hub }`.
 * Only those chains get requirements.
 */
export default function buildRequirements(
  descriptors: Partial<Record<ChainKey, SdkDescriptor>>,
  runtimeAccesses: RuntimeAccesses,
): RequirementSet {
  const placed = new Map<ChainKey, Placed>();
  const unplaced: RuntimeAccess[] = [];
  const place = (chain: ChainKey, access: RuntimeAccess, by: PlacedBy) => {
    const bySelector: Placed = placed.get(chain) ?? new Map();
    const entry = bySelector.get(access.selector) ?? { accesses: [], by: new Set() };
    entry.accesses.push(access);
    entry.by.add(by);
    bySelector.set(access.selector, entry);
    placed.set(chain, bySelector);
  };

  /** The argument fields of a call that take a call, by the descriptors that have the call. */
  const callFields = (selector: Selector): string[] => [
    ...new Set(CHAIN_KEYS.flatMap((key) => descriptors[key]?.callFields(selector) ?? [])),
  ];

  /**
   * The chains of the calls a call is given; null when not every one of them was followed.
   * An entry only referred to, as in `if (!api.tx.Sudo?.sudo)`, sends nothing itself: it goes
   * with the calls of that entry in its file.
   */
  const wrappedChains = (access: RuntimeAccess, fields: string[], within: Set<RuntimeAccess>): ChainKey[] | null => {
    const sameEntry = (other: RuntimeAccess) =>
      other.wraps && other.chain === null && other.file === access.file && other.selector === access.selector;
    const sites = access.wraps ? [access] : runtimeAccesses.accesses.filter(sameEntry);
    // `within`: a traced value can loop back to the call it is passed to.
    if (sites.length === 0 || within.has(access)) return null;
    within.add(access);
    const { kind, group } = parseSelector(access.selector);
    const chains = new Set<ChainKey>();
    for (const { wraps = {} } of sites) {
      const given = "*" in wraps ? Object.values(wraps) : fields.map((field) => wraps[field]);
      for (const carried of given) {
        if (!carried?.complete || carried.calls.length === 0) return null;
        for (const call of carried.calls) {
          const inner = chainsOf(call, within);
          // Both calls go out on one chain. A chain guessed from the inner call's pallet must have this call's pallet too.
          for (const chain of inner.chains) {
            if (inner.by === "chain" || descriptors[chain]?.hasGroup(kind, group)) chains.add(chain);
          }
        }
      }
    }
    within.delete(access);
    return CHAIN_KEYS.filter((key) => chains.has(key));
  };

  const chainsOf = (access: RuntimeAccess, within = new Set<RuntimeAccess>()): { chains: readonly ChainKey[]; by: PlacedBy } => {
    if (access.chain !== null) return { chains: [access.chain], by: "chain" };
    const fields = callFields(access.selector);
    const wrapped = fields.length > 0 ? wrappedChains(access, fields, within) : null;
    if (wrapped) return { chains: wrapped, by: "wrapped" };
    const { kind, group } = parseSelector(access.selector);
    return { chains: CHAIN_KEYS.filter((key) => descriptors[key]?.hasGroup(kind, group)), by: "pallet" };
  };

  for (const access of runtimeAccesses.accesses) {
    const { chains, by } = chainsOf(access);
    const targets = chains.filter((chain) => descriptors[chain] !== undefined);
    if (targets.length === 0) unplaced.push(access);
    for (const chain of targets) place(chain, access, by);
  }

  const chains = CHAIN_KEYS.flatMap((chain) => {
    const descriptor = descriptors[chain];
    if (!descriptor) return [];
    const entries = [...(placed.get(chain) ?? [])]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([selector, { accesses, by }]): Requirement => ({
          selector,
          get direction() {
            return DIRECTION[parseSelector(this.selector).kind];
          },
          expected: descriptor.entry(selector) ?? null,
          accesses,
          // The surest way any of its accesses got here.
          placedBy: by.has("chain") ? "chain" : by.has("wrapped") ? "wrapped" : "pallet",
          get optional() {
            return this.accesses.every((access) => access.optional);
          },
        }),
      );
    return [
      {
        chain,
        descriptor,
        entries,
        get usesTransactions() {
          return this.entries.some(({ selector }) => parseSelector(selector).kind === "tx");
        },
      },
    ];
  });

  return { chains, unplaced };
}
