import type { ChainKey, Selector } from "../../model/types.ts";

/** What reaches one field of a built call's argument. See FieldTracer in trace/field-tracer.ts. */
export interface Carried {
  /** The built calls the field's value may come from. */
  calls: RuntimeAccess[];
  /** False when part of the value could not be followed inside the file. */
  complete: boolean;
}

/** An SDK source location that accesses a runtime API. */
export interface RuntimeAccess {
  selector: Selector;
  /** Null when the scanner cannot identify the chain. */
  chain: ChainKey | null;
  /** Optional chaining on the pallet or entry. */
  optional: boolean;
  /** Relative to the scan root; package-prefixed when scanning multiple roots. */
  file: string;
  line: number;
  /**
   * On a call the SDK builds, `api.tx.Sudo.sudo({ call })`: per field of its argument, what
   * reaches it, left out for a plain value. `*` is the whole argument, when it is not written
   * out field by field, and also stands for an entry handed on as a value, which is called
   * elsewhere. Absent on an entry that is only tested (`if (!api.tx.Sudo?.sudo)`).
   */
  wraps?: Record<string, Carried>;
}
