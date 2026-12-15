import type SdkDescriptor from "../../inputs/descriptor/index.ts";
import type { ChainKey, Direction, Entry, Selector } from "../../model/types.ts";
import type { RuntimeAccess } from "../../inputs/runtime-access/types.ts";

/** An SDK requirement for one metadata entry on one chain. */
export interface Requirement {
  selector: Selector;
  get direction(): Direction;
  /** D's entry for this selector: the types the SDK was built against. Null when D lacks it. */
  expected: Entry | null;
  accesses: RuntimeAccess[];
  /**
   * How the chain was found: named in the code, or inferred from the descriptor's
   * pallet/runtime API, or, for a call that is given calls, the chain of those calls.
   */
  placedBy: "chain" | "pallet" | "wrapped";
  /** Every access is written with `?.`. Shown in the report only: `?.` guards nothing on polkadot-api's typed API. */
  get optional(): boolean;
}

/** SDK requirements for one chain. */
export interface Requirements {
  chain: ChainKey;
  /** Descriptor used to resolve expected types. */
  descriptor: SdkDescriptor;
  /** Sorted by selector. */
  entries: Requirement[];
  /** Has a tx requirement; enables pipeline checks and extrinsic-version diffing. */
  get usesTransactions(): boolean;
}

/** R: the requirements for each chain the caller gave a descriptor for. */
export interface RequirementSet {
  chains: Requirements[];
  /** Accesses no chain took: their chain has no descriptor, no descriptor has their pallet, or the calls they wrap went nowhere. */
  unplaced: RuntimeAccess[];
}
