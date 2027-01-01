# Which chain should we check for this batch?

Imagine we come across these lines in the SDK.

```ts
const api = getApi();
const calls = getCalls();

api.tx.Utility.batch_all({ calls });
```

The SDK uses `api` to talk to a chain. We can't tell from these lines which
one `getApi()` picked. Several chains support `Utility.batch_all`, so seeing
that name alone doesn't help us choose.

What about `calls`? It's the list of calls that `batch_all` groups into one
transaction. They all run on the same chain, so the contents of the list
can tell us where the batch runs.

**The job of `trace` is to find out what can end up in `calls`.** The
compatibility checker uses that information to decide which chains to check.

Suppose we find `getCalls` a few lines above the batch.

```ts
function getCalls() {
  const tx = api.tx.Coinage.transfer(transfer);
  return [tx.decodedCall];
}
```

Following `calls` back to `getCalls()`, we find a list with just one item.
`tx.decodedCall` is the call we built with `Coinage.transfer`.
Of the [three Paseo chains in our tests](../../../core/requirements/test.ts),
only People has the `Coinage` pallet. So the checker can match this batch
to **People** without ever seeing how `getApi()` picked the chain.

## What if another function adds to the list?

This time the SDK starts with an empty list and fills it before building the batch.

```ts
const api = getApi();

function add(list, tx) {
  list.push(tx.decodedCall);
}

const calls = [];
if (onPeople) calls.push(api.tx.Coinage.transfer(transfer).decodedCall);
else add(calls, api.tx.TransactionStorage.authorize_account({ who }));

api.tx.Utility.batch_all({ calls });
```

If we only look for `calls.push(...)`, we find the transfer and conclude
that the batch always runs on People. We'd miss the `else` branch. Inside
`add`, the very same array goes by a different name, `list`.

This is why the tracer follows values in **both directions**.

1. **Backward from the batch.** Where did `calls` come from? It started as
   `[]`, and `calls.push(...)` added a `Coinage.transfer` in the first branch.
2. **Forward through uses of the list.** Who else can change it? The second
   branch passes `calls` to `add` as `list`. There we find `list.push(tx.decodedCall)`.
3. **Backward from the second push.** Where did `tx` come from? It's the
   second argument to `add`, which is a `TransactionStorage.authorize_account` call.

Of our three chains, only Bulletin has `TransactionStorage`. We don't know
which branch will run, so we check the batch on **People and Bulletin**.

## What makes a trace incomplete?

Replace the implementation of `add` with a declaration in the same file.

```ts
declare function add(list: unknown[], tx: unknown): void;
```

We can still see the transfer going into `calls`. We can also see the
authorization passed to `add`, but we can no longer tell whether `add` puts
it in the list. The tracer keeps the transfer and marks the result incomplete.

| What the tracer sees | Calls it can link to the batch | Complete? | Chains checked for the batch |
| --- | --- | --- | --- |
| Implementation of `add` | Transfer and authorization | Yes | People, Bulletin |
| Declaration only | Transfer | No | People, Asset Hub, Bulletin |

Using just the transfer to choose a chain would skip Bulletin. With an incomplete
trace, the checker falls back to every chain that has the `Utility` pallet.

## How the code records what it found

[`readsIn`](../reads.ts) parses one source file and walks its syntax tree.
The scanner collects every JavaScript call in `functionCalls`, including
`add(...)` and `list.push(...)`. It also recognizes `api.tx.Utility.batch_all`
as a **builder**, a function that builds a transaction.

[`recordWraps`](index.ts) links that transaction to the calls it contains.
For the batch above, `batch.wraps.calls` holds the result for the field named `calls`.
[`buildRequirements`](../../../core/requirements/index.ts) uses those links
and the chain descriptors to decide which chains to check.

### How to read `wraps`

[`builders.ts`](builders.ts) splits the first argument into fields.
[`WrappedCalls`](../types.ts) maps each field to a `TraceResult`. Its `calls`
list links to the inner transactions. Its `complete` flag tells us whether
the tracer could account for everything that might add another call.

Suppose `tx` is a transaction built with `api.tx.System.remark({ remark: "hello" })`
and `args` is `{ call: tx.decodedCall }`.

| SDK code | What we record | Why |
| --- | --- | --- |
| `if (!api.tx.Sudo?.sudo)` | No `wraps` | Checking whether the builder exists builds nothing. |
| `api.tx.System.remark({ remark: "hello" })` | `wraps = {}` | The SDK built a transaction. The string contains no calls, so we omit that field. |
| `api.tx.Sudo.sudo({ call: tx.decodedCall })` | `wraps.call` | We can see the field name and link it to `System.remark`. |
| `api.tx.Sudo.sudo(args)` | `wraps["*"]` with `complete: true` | We trace the whole argument and find the same `System.remark`. |
| `submit(api.tx.Sudo.sudo)` | `wraps["*"]` with `complete: false` | Other code receives the builder. We cannot see what arguments it might pass. |

The last two rows use the same key. `"*"` tells us the result covers the
whole argument. Check `complete` separately to see how much we could follow.

The tracer stops at each built transaction, so a batch inside a sudo call
produces two links, `sudo → batch → inner call`. The descriptors tell
`buildRequirements` which fields actually take calls. An explicit chain
always wins. Otherwise, each relevant field needs a complete trace with at
least one call before the checker can use the wrapped calls to choose chains.

## Where to follow the trace in the code

**Per file.** `recordWraps` creates two objects that every field can reuse.

- [`WriteTracker`](WriteTracker.ts) indexes writes such as `list.push(tx.decodedCall)`.
  The [syntax helpers](ast.ts) use TypeScript symbols to distinguish variables
  with the same spelling in different scopes.
- [`FunctionResolver`](FunctionResolver.ts) caches callers. In the example,
  `parameterFor` takes us from `calls` to `list` and `argumentsFor` takes us
  from `tx` back to the authorization passed to `add`.

**Per field.** Each [`FieldTracer.trace`](FieldTracer.ts) starts with fresh state so tracing one
field cannot hide a call that also reaches another field.

- `#traceBackward` remembers visited expressions to break cycles. It keeps the
  internal [`changeable`](types.ts) flag so a second name for the same list or
  object still gets checked. The tracer treats a built transaction as fixed.
- `#followMutableUses` checks each queued name or helper once. A write through
  another name starts a new backward trace, which can add more checks to the
  same queue.
- [`combine`](results.ts) keeps each access once. A single `UNKNOWN` makes the
  result incomplete. The field also becomes incomplete if a mutable value
  reaches code the tracer cannot follow.

## Limits and tests

The scan uses TypeScript to resolve names within one file. It combines possible
writes across branches and statement order, so a write after the batch can also
appear in the result. It does not follow imports or check runtime dispatch.
For example, `this.build()` resolves against the enclosing class even if a
subclass overrides it. A backward trace beyond `MAX_DEPTH` returns `UNKNOWN`.

When changing the tracer, check both the [field results](../test.ts) and the
[chain placement](../../../core/requirements/test.ts). Run both suites from the repository root.

```sh
node --import tsx --test environments/sdk-compat/inputs/runtime-access/test.ts environments/sdk-compat/core/requirements/test.ts
```
